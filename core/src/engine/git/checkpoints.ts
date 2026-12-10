import type { ChangedFile, FileChange } from "@comet/protocol"
import { accessSync, constants, existsSync, mkdirSync } from "node:fs"
import { copyFile, mkdtemp, rm, stat, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { instanceName } from "../../platform/data-files"
import { git, GitError } from "./git"

/**
 * Checkpoints of the working tree, so Comet can show what a turn or a thread changed, after T3 Code. A
 * snapshot is a Git tree built in a temporary index file, and a checkpoint is a commit of that tree.
 * The user's index, working tree and branches are never touched. Untracked files that are not ignored
 * are included, because new files are changes too. A project in a subfolder of a repo snapshots only
 * its own folder.
 */

/** Git's tree with no files, which a repo with no commits compares with. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

/** Who checkpoint commits name as their author, so they never need the user's identity. */
const CHECKPOINT_AUTHOR = { GIT_AUTHOR_NAME: "Comet", GIT_AUTHOR_EMAIL: "comet@localhost", GIT_COMMITTER_NAME: "Comet", GIT_COMMITTER_EMAIL: "comet@localhost" }

/** The first line of a checkpoint commit's message. */
const CHECKPOINT_TITLE = "Comet checkpoint"

/** The first line of a pre-restore safety snapshot commit's message. */
const RESTORE_BACKUP_TITLE = "Comet pre-restore backup"
const MAX_RESTORE_BACKUPS = 20
let lastBackupStamp = 0

/** The most Comet reads of one diff, after T3 Code. A longer file list fails, and a longer patch is cut. */
const MAX_DIFF_BYTES = 10_000_000

/**
 * Settings that change what Git prints, pinned so a user's own config cannot change it: paths from the
 * repo's root and written out as they are, blank context lines kept as a space, and no signature lines
 * in a log.
 */
const GIT_DEFAULTS = ["-c", "diff.relative=false", "-c", "core.quotePath=false", "-c", "diff.suppressBlankEmpty=false", "-c", "log.showSignature=false"]

/** The status each of Git's raw status letters stands for. A copy is a new file. A type change is a change to the file. */
const STATUS_OF: Readonly<Record<string, FileChange["status"]>> = { A: "added", C: "added", D: "deleted", R: "renamed", M: "modified", T: "modified" }

/** How Git diffs two trees for Comet: renames found, and no external diff tools or text conversion. */
const DIFF_FLAGS = ["-M", "--no-ext-diff", "--no-textconv", "--submodule=short"]

/** Keeps Git's warnings in the words `NOT_READ` looks for. */
const PLAIN_WORDS = { LC_ALL: "C" }
/** How Git warns of a folder it could not list or look into, or of a file it could not look at. */
const NOT_READ = /^(?:warning: could not open directory '(.*)\/'|warning: unable to access '(.*)\/\.gitignore'|(?!warning: |error: |fatal: )(.+)): Permission denied$/gm

/** The exit code of a `git add --ignore-errors` that left files out. */
const LEFT_FILES_OUT = 1

/** The project's folder at one moment. */
interface Snapshot {
  readonly tree: string
  /**
   * The paths Git could not record, such as an unreadable file or a repo with no commits, from the repo's
   * root. The tree holds none of a new one, and an older version of a tracked one, so no diff may compare them.
   */
  readonly skipped: readonly string[]
}

/** The project's folder as it is now, or undefined outside a Git repo. It throws when Git fails in a repo. */
export async function snapshot(dir: string, signal?: AbortSignal): Promise<Snapshot | undefined> {
  const index = await userIndex(dir, signal)
  return index === undefined ? undefined : takeSnapshot(dir, index, signal)
}

/** The user's index as Git names it from `dir`. Undefined outside a working tree. An aborted read throws, so it never reads as no repo. */
async function userIndex(dir: string, signal?: AbortSignal): Promise<string | undefined> {
  const [inWorkTree, index] = await git(dir, ["rev-parse", "--is-inside-work-tree", "--git-path", "index"], { signal }).then(
    (out) => out.trim().split("\n"),
    (error) => {
      if (signal?.aborted) throw error
      return []
    },
  )
  return inWorkTree === "true" && index ? index : undefined
}

/** Coalesces simultaneous in-flight snapshots of the same repo index (e.g. turn finish + Space refresh). */
const inflightSnapshots = new Map<string, Promise<Snapshot>>()

const snapshotAbortError = () => Object.assign(new Error("snapshot was aborted."), { name: "AbortError" })

function untilSnapshotAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(snapshotAbortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(snapshotAbortError())
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

/** The project's folder as it is now. `index` is the user's. It throws with Git's message when Git fails. */
function takeSnapshot(dir: string, index: string, signal?: AbortSignal): Promise<Snapshot> {
  if (signal?.aborted) return Promise.reject(snapshotAbortError())
  const key = `${dir}\0${index}`
  let shared = inflightSnapshots.get(key)
  if (!shared) {
    shared = withIndexCopy(dir, index, async (env) => {
      const skipped = await addAll(dir, env)
      return { tree: (await git(dir, ["write-tree"], { env })).trim(), skipped }
    }).finally(() => {
      if (inflightSnapshots.get(key) === shared) inflightSnapshots.delete(key)
    })
    inflightSnapshots.set(key, shared)
  }
  return signal ? untilSnapshotAborted(shared, signal) : shared
}

/**
 * Runs `work` with the environment that gives Git a copy of `original`, the user's index as Git names it
 * from `dir`. In the copy, no bit hides a file's edits.
 */
async function withIndexCopy<T>(dir: string, original: string, work: (env: Record<string, string>) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), "comet-index-"))
  const index = join(scratch, "index")
  const env = { GIT_INDEX_FILE: index }
  try {
    // A copy of the user's index keeps Git's file-stat cache, so `add` hashes only changed files.
    // Without one, as in a repo with no commits, the snapshot starts empty.
    let copied = false
    try {
      const source = isAbsolute(original) ? original : join(dir, original)
      await copyFile(source, index)
      // Git trusts a file's cached stat when the file is older than the index. A copy is newer than its
      // source, so a same-size edit made in the second the user's index was written would look unchanged.
      // Dating the copy a second before its source makes Git check those files, after T3 Code.
      const { mtimeMs } = await stat(source)
      const backdated = new Date(mtimeMs - 1000)
      await utimes(index, backdated, backdated)
      copied = true
    } catch {
      await git(dir, ["read-tree", "--empty"], { env, signal })
    }
    // A copy that keeps its bits still snapshots every other file, so a failure here is not a reason to start empty.
    if (copied) await unhide(dir, env, signal).catch(() => undefined)
    return await work(env)
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * Adds every file to a copied index, and returns the paths Git could not add. One such file fails the whole
 * add, so the add then runs again without them, after T3 Code.
 */
async function addAll(dir: string, env: Record<string, string>, signal?: AbortSignal): Promise<string[]> {
  // With safecrlf, Git refuses a file whose line endings it would change. A snapshot changes no file.
  let warnings = ""
  const add = (flags: string[], without: readonly string[]) => git(dir, ["-c", "core.safecrlf=false", "add", "-A", ...flags, "--", ...comparable(without)], { env: { ...env, ...PLAIN_WORDS }, onErrors: (text) => (warnings = text), signal })
  try {
    await add([], [])
    return await unreadableFolders(dir, warnings, signal)
  } catch (error) {
    // A git that ran out of time would only do so again, and an aborted one is not a GitError either.
    if (!(error instanceof GitError)) throw error
  }
  // Git gives up at a folder it can list and not look into, whatever the flags.
  const folders = await unreadableFolders(dir, warnings, signal)
  await add(["--ignore-errors"], folders).catch((error) => {
    if (!(error instanceof GitError) || error.code !== LEFT_FILES_OUT) throw error
  })
  // What still differs from the index, or is not in it, is what the add left out. Git lists a repo with a slash.
  const left = await git(dir, ["ls-files", "-z", "--full-name", "--modified", "--others", "--exclude-standard"], { env, signal })
  return [...new Set([...left.split("\0").filter(Boolean).map((path) => path.replace(/\/$/, "")), ...folders])]
}

/**
 * The folders Git warned that it could not read, from the repo's root. Git passes over such a folder and
 * succeeds. What is in it then reads as it is in the user's index, so a new file would look deleted and an
 * edit undone.
 */
async function unreadableFolders(dir: string, warnings: string, signal?: AbortSignal): Promise<string[]> {
  const named = [...warnings.matchAll(NOT_READ)].map(([, listed, entered, path]) => listed ?? entered ?? dirname(path!))
  if (!named.length) return []
  const root = (await git(dir, ["rev-parse", "--show-toplevel"], { signal })).replace(/\n$/, "")
  // Git names a file it cannot read the same way, and a name with a newline reads as another. So each folder is checked.
  return [...new Set(named)].filter((folder) => folder !== "." && existsSync(join(root, folder)) && !readable(join(root, folder)))
}

/** Whether a folder can be listed and what is in it can be read. */
function readable(folder: string): boolean {
  try {
    accessSync(folder, constants.R_OK | constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Clears the bits on a copied index that make `git add` pass over a file, so its edits reach the
 * snapshot: assume-unchanged on every file, and skip-worktree on every file that is on disk. A sparse
 * checkout leaves its skip-worktree files off the disk, so those keep the bit and never read as deleted.
 */
async function unhide(dir: string, env: Record<string, string>, signal?: AbortSignal) {
  const assumed: string[] = []
  const skipped: string[] = []
  // `ls-files -v` tags normal tracked files with 'H' (72), assume-unchanged with lowercase (97-122), and skip-worktree with 'S'/'s' (83/115).
  const out = await git(dir, ["ls-files", "-v", "-z"], { env, signal })
  let start = 0
  while (start < out.length) {
    let end = out.indexOf("\0", start)
    if (end < 0) end = out.length
    if (end - start > 2) {
      const code = out.charCodeAt(start)
      if (code !== 72) {
        const path = out.slice(start + 2, end)
        if (code >= 97 && code <= 122) assumed.push(path)
        if ((code === 83 || code === 115) && existsSync(join(dir, path))) skipped.push(path)
      }
    }
    start = end + 1
  }
  // Each call locks the index, so they run one after the other.
  for (const [flag, paths] of [["--no-assume-unchanged", assumed], ["--no-skip-worktree", skipped]] as const) {
    if (paths.length) await git(dir, ["update-index", flag, "-z", "--stdin"], { env, input: paths.join("\0"), signal })
  }
}

/** The last commit's tree, for uncommitted changes. A repo with no commits compares with no files. Undefined outside a Git repo. */
export async function headTree(dir: string, signal?: AbortSignal): Promise<string | undefined> {
  // An aborted read throws, so it never reads as no repo or no commits.
  const unlessAborted = <T>(fallback: T) => (error: unknown): T => {
    if (signal?.aborted) throw error
    return fallback
  }
  // Both run at once: a repo with no commits fails the second, and only the first tells it from no repo.
  const [inRepo, tree] = await Promise.all([
    git(dir, ["rev-parse", "--git-dir"], { signal }).then(() => true, unlessAborted(false)),
    git(dir, ["rev-parse", "HEAD^{tree}"], { signal }).then((out) => out.trim(), unlessAborted(EMPTY_TREE)),
  ])
  return inRepo ? tree : undefined
}

/**
 * Where the branch left the default branch, for the branch's changes: the merge base with the remote's
 * default branch, else with a local main or master. On the default branch, that is where the remote's
 * copy of it stands, so the branch's changes are its unpushed commits and its uncommitted work. With no
 * default branch to compare with, it is the last commit, so the changes are the uncommitted ones.
 */
export async function branchBase(dir: string, signal?: AbortSignal): Promise<string | undefined> {
  // An aborted read throws, so it never reads as no default branch.
  const orNothing = (error: unknown) => {
    if (signal?.aborted) throw error
    return ""
  }
  const remoteHead = (await git(dir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { signal }).catch(orNothing)).trim()
  for (const candidate of [remoteHead, "main", "master"].filter(Boolean)) {
    const base = (await git(dir, ["merge-base", "HEAD", candidate], { signal }).catch(orNothing)).trim()
    if (base) return base
  }
  return headTree(dir, signal)
}

/** Where Comet's checkpoint refs live. Each Comet instance keeps its own, so one never removes another's. */
const refPrefix = () => `refs/comet/${instanceName()}/checkpoints/`

/** Separate ref namespace for pre-restore backups so startup checkpoint pruning preserves undo snapshots. */
const backupRefPrefix = () => `refs/comet/${instanceName()}/restore-backups/`

async function createCheckpointCommit(dir: string, title: string): Promise<string | undefined> {
  // Both run at once. A repo with no commits has no HEAD and fails the second, so HEAD needs a call of its own.
  const [index, head] = await Promise.all([
    userIndex(dir),
    git(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]).then((out) => out.trim(), () => ""),
  ])
  if (index === undefined) return undefined
  const { tree, skipped } = await takeSnapshot(dir, index)
  const message = skipped.length ? `${title}\n\n${JSON.stringify(skipped)}` : title
  return (await git(dir, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-F", "-"], { env: CHECKPOINT_AUTHOR, input: message })).trim()
}

/**
 * Takes a checkpoint of the project and returns its commit, or undefined outside a Git repo. The commit
 * holds a snapshot, its parent is HEAD at the time and its date is when it was taken, so it records
 * where history stood. Its message lists the paths the snapshot skipped. A ref keeps it from `git gc`. It throws when Git fails in a repo, after T3 Code:
 * a failure is not a sign that the project has no repo.
 */
export async function capture(dir: string): Promise<string | undefined> {
  const commit = await createCheckpointCommit(dir, CHECKPOINT_TITLE)
  if (!commit) return undefined
  await git(dir, ["update-ref", `${refPrefix()}${commit}`, commit])
  return commit
}

/**
 * Captures a pre-restore safety snapshot under a separate ref namespace that survives `releaseCheckpoints()`,
 * keeping up to `maxBackups` most recent snapshots per repo so users can undo destructive folder resets.
 */
export async function captureRestoreBackup(dir: string, maxBackups = MAX_RESTORE_BACKUPS): Promise<string | undefined> {
  const commit = await createCheckpointCommit(dir, RESTORE_BACKUP_TITLE)
  if (!commit) return undefined
  const stamp = Math.max(Date.now(), lastBackupStamp + 1)
  lastBackupStamp = stamp
  const prefix = backupRefPrefix()
  await git(dir, ["update-ref", `${prefix}${String(stamp).padStart(15, "0")}-${commit}`, commit])
  if (maxBackups >= 0) {
    const refs = (await git(dir, ["for-each-ref", "--sort=refname", "--format=%(refname)", prefix]).catch(() => ""))
      .split("\n")
      .filter(Boolean)
    const excess = refs.slice(0, Math.max(0, refs.length - maxBackups))
    if (excess.length) {
      await git(dir, ["update-ref", "--stdin"], { input: excess.map((ref) => `delete ${ref}\n`).join("") }).catch(() => undefined)
    }
  }
  return commit
}

/** Lists persistent pre-restore safety snapshots stored in `dir`'s repo in chronological order. */
export async function listRestoreBackups(dir: string): Promise<{ readonly ref: string; readonly commit: string }[]> {
  const out = await git(dir, ["for-each-ref", "--sort=refname", "--format=%(refname)\t%(objectname)", backupRefPrefix()]).catch(() => "")
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [ref = "", commit = ""] = line.split("\t")
      return { ref, commit }
    })
}

/**
 * Restores `dir` from a pre-restore backup: the newest, or the one whose commit starts with `commitPrefix`.
 * It throws when no backup exists, or when the prefix matches none or more than one commit.
 */
export async function restoreFromBackup(dir: string, commitPrefix?: string): Promise<{ readonly commit: string; readonly ref: string }> {
  const backups = await listRestoreBackups(dir)
  if (!backups.length) throw new Error("No pre-restore backup snapshots were found for this repository.")
  const prefix = commitPrefix?.trim().toLowerCase()
  let target = backups.at(-1)!
  if (prefix) {
    const matches = backups.filter((backup) => backup.commit.toLowerCase().startsWith(prefix))
    if (!matches.length) throw new Error(`No pre-restore backup matched "${commitPrefix}".`)
    if (new Set(matches.map((backup) => backup.commit)).size > 1) throw new Error(`Backup prefix "${commitPrefix}" is ambiguous; pass more characters.`)
    target = matches.at(-1)!
  }
  await restoreCheckpoint(dir, target.commit)
  return { commit: target.commit, ref: target.ref }
}

/** How many `git clean` passes may uncover newly un-ignored files after restoring `.gitignore`. */
const MAX_CLEAN_PASSES = 5

/**
 * Restores `dir` to the snapshot in `commit`, leaving ignored files, unreadable paths, nested repos
 * that `capture` left out, and sibling folders outside `dir` untouched. Keeps the user's index at HEAD.
 */
export async function restoreCheckpoint(dir: string, commit: string): Promise<void> {
  if ((await userIndex(dir)) === undefined) throw new Error("Comet can restore files only inside a Git repository.")
  try {
    await git(dir, ["cat-file", "-e", `${commit}^{commit}`])
  } catch {
    throw new Error("Comet could not find the Git checkpoint to restore.")
  }
  const body = await git(dir, ["log", "--no-walk", "--format=%b", commit])
  const skipped = body.trim() ? (JSON.parse(body) as string[]) : []
  const scope = comparable(skipped)
  const [tracked, ignoreCase, sparseCheckout] = await Promise.all([
    git(dir, [...GIT_DEFAULTS, "ls-files", "--cached", `--with-tree=${commit}`, "-z", "--", ...scope]),
    git(dir, ["config", "--bool", "--get", "core.ignorecase"]).then((out) => out.trim() === "true", () => false),
    git(dir, ["config", "--bool", "--get", "core.sparsecheckout"]).then((out) => out.trim() === "true", () => false),
  ])
  if (tracked.length > 0) {
    const restore = [...GIT_DEFAULTS, "restore", "--source", commit, "--worktree", "--staged", ...(sparseCheckout ? [] : ["--ignore-skip-worktree-bits"]), "--", ...scope]
    await git(dir, restore)
    // On a case-insensitive volume, removing one case can delete a file written under another in the same pass.
    if (ignoreCase) {
      const missing = await git(dir, [...GIT_DEFAULTS, "ls-files", "--deleted", "-z", "--", ...scope])
      if (missing.length > 0) await git(dir, restore)
    }
  }
  mkdirSync(dir, { recursive: true })
  for (let pass = 0; pass < MAX_CLEAN_PASSES; pass++) {
    const cleaned = await git(dir, [...GIT_DEFAULTS, "clean", "-fd", "--", ...scope], { env: PLAIN_WORDS })
    if (!cleaned.trim()) break
  }
  const hasHead = await git(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(() => true, () => false)
  if (hasHead) await git(dir, [...GIT_DEFAULTS, "reset", "--quiet", "--", ...scope])
  else await git(dir, [...GIT_DEFAULTS, "rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ...scope])
  mkdirSync(dir, { recursive: true })
}

/**
 * `capture`, or undefined when Git fails or `ms` pass first. After T3 Code, a huge or slow repo starts its first
 * turn without a baseline rather than hold the prompt. A capture that ends later names no thread, so
 * `releaseCheckpoints` lets Git prune it.
 */
export function captureWithin(dir: string, ms: number): Promise<string | undefined> {
  return Promise.race([capture(dir).catch(() => undefined), Bun.sleep(ms).then(() => undefined)])
}

/**
 * Lets Git prune the checkpoints no thread names any more. Checkpoint refs belong to a repo, which every
 * project in one of its folders or worktrees shares, so the commits a repo keeps are gathered from all of
 * them. A project that is not in a repo, or no longer exists, is skipped.
 */
export async function releaseCheckpoints(threads: readonly { readonly project: string; readonly commits: readonly string[] }[]): Promise<void> {
  if (!threads.length) return
  const byProject = new Map<string, Set<string>>()
  for (const { project, commits } of threads) {
    let keep = byProject.get(project)
    if (!keep) {
      keep = new Set<string>()
      byProject.set(project, keep)
    }
    for (const commit of commits) keep.add(commit)
  }
  const resolved = await Promise.all(
    [...byProject.entries()].map(async ([project, commits]) => ({
      project,
      commits,
      repo: (await git(project, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).catch(() => "")).trim(),
    })),
  )
  const repos = new Map<string, { readonly dir: string; readonly keep: Set<string> }>()
  for (const { project, commits, repo } of resolved) {
    if (!repo) continue
    const found = repos.get(repo) ?? { dir: project, keep: new Set<string>() }
    for (const commit of commits) found.keep.add(commit)
    repos.set(repo, found)
  }
  await Promise.all([...repos.values()].map(({ dir, keep }) => keepCheckpoints(dir, keep).catch(() => undefined)))
}

/** Removes the refs of this Comet's checkpoints in a repo that `keep` does not name, so Git may prune them. */
async function keepCheckpoints(dir: string, keep: ReadonlySet<string>): Promise<void> {
  const refs = (await git(dir, ["for-each-ref", "--format=%(refname)", refPrefix()])).split("\n").filter(Boolean)
  const stale = refs.filter((ref) => !keep.has(ref.slice(refPrefix().length)))
  if (stale.length) await git(dir, ["update-ref", "--stdin"], { input: stale.map((ref) => `delete ${ref}\n`).join("") })
}

/**
 * What changed between two checkpoints, without the files Git brought in. When HEAD moved between them,
 * as after a branch switch, a pull or a rebase, the two snapshots also differ in every file the new
 * commits touch. Only the files the work in between could have written stay, after T3 Code.
 */
async function checkpointEntries<T extends { readonly path: string; readonly previousPath?: string }>(
  dir: string,
  from: string,
  to: string,
  readFiles: (fromTree: string, toTree: string, skipped: readonly string[]) => Promise<readonly T[]>,
  signal?: AbortSignal,
): Promise<Omit<T, "previousPath">[]> {
  const log = await git(dir, ["log", "--no-walk=unsorted", "-z", "--format=%P %ct%n%b", from, to], { signal })
  const [first, last] = log.split("\0").map((entry) => {
    const [info = "", body = ""] = entry.split("\n")
    const [head = "", at = ""] = info.split(" ")
    return { head, at, skipped: body ? (JSON.parse(body) as string[]) : [] }
  })
  const [startHead, startedAt, endHead] = [first?.head ?? "", first?.at ?? "", last?.head ?? ""]
  const files = await readFiles(`${from}^{tree}`, `${to}^{tree}`, [...(first?.skipped ?? []), ...(last?.skipped ?? [])])
  if (!startHead || !endHead || startHead === endHead) return files.map(withoutPreviousPath)
  // A failed read keeps no file: an empty summary is better than one listing a whole branch.
  const written = await writtenPaths(dir, { from, startHead, startedAt, to, endHead }, signal).catch((error) => {
    if (signal?.aborted) throw error
    return new Set<string>()
  })
  return files.filter((file) => written.has(file.path) || (file.previousPath !== undefined && written.has(file.previousPath))).map(withoutPreviousPath)
}

/** What changed between two checkpoints, with unified patches for Review. */
export function checkpointChanges(dir: string, from: string, to: string, signal?: AbortSignal): Promise<FileChange[]> {
  return checkpointEntries(dir, from, to, (fromTree, toTree, skipped) => treeChanges(dir, fromTree, toTree, skipped, signal), signal)
}

/** What changed between two checkpoints without reading unified patches, for per-turn summaries. */
export function checkpointSummary(dir: string, from: string, to: string): Promise<ChangedFile[]> {
  return checkpointEntries(dir, from, to, async (fromTree, toTree, skipped) => (await diffEntries(dir, fromTree, toTree, skipped)).map(withoutPatches))
}

/**
 * The files the work between two checkpoints could have written while HEAD moved from `startHead` to
 * `endHead`: those uncommitted at either checkpoint, and those touched by commits made after the first
 * checkpoint on the way to `endHead`, such as the turn's own commits, an amend or a rebase. Older commits
 * HEAD reached, such as a pulled branch's, are not the turn's work. Commits the turn left behind on
 * another branch are in neither snapshot, so their files never reach the list this filters. T3 Code counts
 * every commit left behind, so a switch off a branch lists that branch's whole history. A merge commit
 * counts only for the files it had to fix by hand, so a clean merge of another branch brings in nothing.
 */
async function writtenPaths(dir: string, points: { from: string; startHead: string; startedAt: string; to: string; endHead: string }, signal?: AbortSignal): Promise<Set<string>> {
  const { from, startHead, startedAt, to, endHead } = points
  const lists = await Promise.all([
    pathsOf(dir, ["diff", startHead, from], signal),
    pathsOf(dir, ["diff", endHead, to], signal),
    pathsOf(dir, ["log", "--format=", "--diff-merges=remerge", `--since=@${startedAt}`, `${startHead}..${endHead}`], signal),
  ])
  return new Set(lists.flat())
}

/** The paths a diff or log command touches, with rename detection off so both names of a moved file show. */
async function pathsOf(dir: string, args: readonly string[], signal?: AbortSignal): Promise<string[]> {
  const output = await git(dir, [...GIT_DEFAULTS, ...args, "--name-only", "-z", "--no-renames", "--no-ext-diff"], { maxBytes: MAX_DIFF_BYTES, signal })
  return output.split("\0").filter(Boolean)
}

const withoutPreviousPath = <T extends { readonly previousPath?: string }>({ previousPath: _previous, ...file }: T): Omit<T, "previousPath"> => file

const withoutPatches = ({ patches: _patches, ...entry }: DiffEntry): Omit<DiffEntry, "patches"> => entry

/** Result of diffing a Git base against the current working snapshot, with a `rev` key for cache validation. */
export interface ChangesWithRev {
  readonly rev?: string
  readonly unchanged: boolean
  readonly files: FileChange[]
}

/**
 * Like `changesSince`, plus an opaque `rev` token (`base:tree[:skipped]`). When `knownRev` matches the
 * current snapshot token, skips running `git diff` / patch generation and returns `{ rev, unchanged: true, files: [] }`.
 */
export async function changesSinceWithRev(
  dir: string,
  readBase: (dir: string, signal?: AbortSignal) => Promise<string | undefined>,
  knownRev?: string,
  signal?: AbortSignal,
): Promise<ChangesWithRev> {
  const [base, current] = await Promise.all([readBase(dir, signal), snapshot(dir, signal)])
  if (!base || !current) return { rev: "empty", unchanged: knownRev === "empty", files: [] }
  const skipped = current.skipped.length ? `:${current.skipped.join(",")}` : ""
  const rev = `${base}:${current.tree}${skipped}`
  if (knownRev && knownRev === rev) return { rev, unchanged: true, files: [] }
  if (current.tree === base) return { rev, unchanged: false, files: [] }
  return { rev, unchanged: false, files: (await treeChanges(dir, base, current.tree, current.skipped, signal)).map(withoutPreviousPath) }
}

/**
 * What changed between the tree `readBase` gives and the working tree now. The base and the snapshot are
 * read at once. No base, as outside a Git repo, gives no changes. It throws when Git fails in a repo.
 */
export async function changesSince(dir: string, readBase: (dir: string) => Promise<string | undefined>): Promise<FileChange[]> {
  return (await changesSinceWithRev(dir, readBase)).files
}

/**
 * How many files and lines changed since the last commit, as Review's uncommitted scope counts them: the
 * project's folder only, new files and their lines included. Undefined outside a Git repo. It throws when Git fails in a repo.
 */
export async function uncommittedCounts(dir: string, signal?: AbortSignal): Promise<{ files: number; additions: number; deletions: number } | undefined> {
  const [base, current] = await Promise.all([headTree(dir, signal), snapshot(dir, signal)])
  if (!base || !current) return undefined
  const entries = base === current.tree ? [] : await diffEntries(dir, base, current.tree, current.skipped, signal)
  return { files: entries.length, additions: entries.reduce((sum, entry) => sum + entry.additions, 0), deletions: entries.reduce((sum, entry) => sum + entry.deletions, 0) }
}

/**
 * The files in `root`, the root of a checkout, that have uncommitted work, new files included, the repos in
 * it that Git does not track, and whether files are there that Git ignores. A folder Git ignores is not read,
 * so a repo in one is named only when it is the folder itself. It throws when Git fails.
 */
export async function uncommittedWork(root: string): Promise<{ files: string[]; repos: string[]; ignored: boolean }> {
  const index = await userIndex(root)
  if (index === undefined) throw new Error(`Git has no working tree at ${root}.`)
  let warnings = ""
  const listed = await withIndexCopy(root, index, (env) =>
    // With renames off, each file is one entry.
    git(root, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"], { env: { ...env, ...PLAIN_WORDS }, onErrors: (text) => (warnings = text) }),
  )
  const [hidden] = await unreadableFolders(root, warnings)
  if (hidden) throw new Error(`Git cannot read ${hidden}.`)
  const entries = listed.split("\0").filter(Boolean).map((entry) => ({ ignored: entry.startsWith("!!"), path: entry.slice(3) }))
  // Git lists each file, so a folder is a repo of its own, or one it ignores.
  const repos = entries.filter(({ path }) => path.endsWith("/") && existsSync(join(root, path, ".git"))).map(({ path }) => path.slice(0, -1))
  const files = entries.filter(({ ignored, path }) => !ignored && !repos.includes(path.slice(0, -1))).map(({ path }) => path)
  return { files, repos, ignored: entries.some(({ ignored }) => ignored) }
}

/** A file's change between two trees, with the path it had before when Git saw it renamed. */
type TreeChange = FileChange & { readonly previousPath?: string }

/** One file's entry in a diff: what happened to it, its paths and its counts, as Git lists them. */
type DiffEntry = Omit<TreeChange, "patch"> & {
  /** A file that changed type, such as a link that became a file, prints as two patches: one removes it and one adds it. */
  readonly patches: 1 | 2
}

/**
 * Each file in the project's folder that differs between two trees, with its counts and its patch. A
 * submodule shows as one line of commits, so its entry keeps its `diff --git` header.
 */
async function treeChanges(dir: string, from: string, to: string, skipped: readonly string[], signal?: AbortSignal): Promise<TreeChange[]> {
  const [entries, patch] = await Promise.all([
    diffEntries(dir, from, to, skipped, signal),
    git(dir, [...GIT_DEFAULTS, "diff", "--no-color", ...DIFF_FLAGS, "--src-prefix=a/", "--dst-prefix=b/", from, to, "--", ...comparable(skipped)], { maxBytes: MAX_DIFF_BYTES, overflow: "truncate", signal }),
  ])
  // Git prints each file's patch in the order it lists the files. A patch header quotes a path that holds a
  // tab, a newline, a quote or a backslash, so the patches are matched to the files by position, not by path.
  // A patch cut at the byte limit leaves the files after the cut with none.
  // A JavaScript `^` also matches after a carriage return, which a file's own line may hold.
  const chunks = patch.split(/(?<=\n)(?=diff --git )/).filter((chunk) => chunk.startsWith("diff --git "))
  let next = 0
  return entries.map(({ patches, ...entry }) => {
    const filePatch = chunks.slice(next, next + patches).join("")
    next += patches
    return { ...entry, patch: filePatch }
  })
}

/** Each file in the project's folder that differs between two trees, with its status, paths and counts. */
async function diffEntries(dir: string, from: string, to: string, skipped: readonly string[], signal?: AbortSignal): Promise<DiffEntry[]> {
  return parseDiff(await git(dir, [...GIT_DEFAULTS, "diff", "--raw", "--numstat", "-z", ...DIFF_FLAGS, from, to, "--", ...comparable(skipped)], { maxBytes: MAX_DIFF_BYTES, signal }))
}

/** The paths a diff compares: the project's folder, without what a snapshot skipped. */
const comparable = (skipped: readonly string[]) => [".", ...skipped.map((path) => `:(top,exclude,literal)${path}`)]

/**
 * `git diff --raw --numstat -z`: each file's raw entry, then each file's counts, in the same order. A raw
 * entry is `:<modes> <hashes> <status>` and its path, or for a rename or a copy the old and the new path.
 * Counts are `added\tremoved\tpath`, or `added\tremoved\t` and then the two paths. A binary file counts
 * "-". With `-z`, Git writes every path as it is, so a path may hold a tab.
 */
function parseDiff(output: string): DiffEntry[] {
  const fields = output.split("\0")
  const raw: { status: string; path: string; previousPath?: string }[] = []
  let index = 0
  while (fields[index]?.startsWith(":")) {
    const status = fields[index]!.split(" ").at(-1)!
    if (status.startsWith("R") || status.startsWith("C")) {
      raw.push({ status, previousPath: fields[index + 1]!, path: fields[index + 2]! })
      index += 3
    } else {
      raw.push({ status, path: fields[index + 1]! })
      index += 2
    }
  }
  return raw.map((entry) => {
    const counts = fields[index]!
    const added = counts.slice(0, counts.indexOf("\t"))
    const removed = counts.slice(added.length + 1, counts.indexOf("\t", added.length + 1))
    index += entry.previousPath === undefined ? 1 : 3
    const letter = entry.status[0]!
    return {
      path: entry.path,
      status: STATUS_OF[letter] ?? "modified",
      additions: Number(added) || 0,
      deletions: Number(removed) || 0,
      patches: letter === "T" ? 2 : 1,
      ...(entry.previousPath === undefined || letter === "C" ? {} : { previousPath: entry.previousPath }),
    }
  })
}
