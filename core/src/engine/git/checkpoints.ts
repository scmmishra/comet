import type { ChangedFile, FileChange } from "@comet/protocol"
import { accessSync, constants, existsSync, mkdirSync } from "node:fs"
import { copyFile, mkdtemp, rm, stat, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { abortError, InFlight } from "../../platform/abort"
import { instanceName } from "../../platform/data-files"
import { git, GitError } from "./git"

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

const CHECKPOINT_AUTHOR = { GIT_AUTHOR_NAME: "Comet", GIT_AUTHOR_EMAIL: "comet@localhost", GIT_COMMITTER_NAME: "Comet", GIT_COMMITTER_EMAIL: "comet@localhost" }

const CHECKPOINT_TITLE = "Comet checkpoint"

const RESTORE_BACKUP_TITLE = "Comet pre-restore backup"
const MAX_RESTORE_BACKUPS = 20
let lastBackupStamp = 0

const MAX_DIFF_BYTES = 10_000_000

const GIT_DEFAULTS = ["-c", "diff.relative=false", "-c", "core.quotePath=false", "-c", "diff.suppressBlankEmpty=false", "-c", "log.showSignature=false"]

const STATUS_OF: Readonly<Record<string, FileChange["status"]>> = { A: "added", C: "added", D: "deleted", R: "renamed", M: "modified", T: "modified" }

const DIFF_FLAGS = ["-M", "--no-ext-diff", "--no-textconv", "--submodule=short"]

const PLAIN_WORDS = { LC_ALL: "C" }
const NOT_READ = /^(?:warning: could not open directory '(.*)\/'|warning: unable to access '(.*)\/\.gitignore'|(?!warning: |error: |fatal: )(.+)): Permission denied$/gm

const LEFT_FILES_OUT = 1

interface Snapshot {
  readonly tree: string
  readonly skipped: readonly string[]
}

export async function snapshot(dir: string, signal?: AbortSignal): Promise<Snapshot | undefined> {
  const index = await userIndex(dir, signal)
  return index === undefined ? undefined : takeSnapshot(dir, index, { signal })
}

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

const inflightSnapshots = new InFlight<Snapshot>()

function takeSnapshot(dir: string, index: string, options?: { readonly signal?: AbortSignal; readonly fresh?: boolean }): Promise<Snapshot> {
  return inflightSnapshots.run(
    `${dir}\0${index}`,
    (workSignal) =>
      withIndexCopy(
        dir,
        index,
        async (env) => {
          const skipped = await addAll(dir, env, workSignal)
          return { tree: (await git(dir, ["write-tree"], { env, signal: workSignal })).trim(), skipped }
        },
        workSignal,
      ),
    { signal: options?.signal, fresh: options?.fresh, label: "snapshot" },
  )
}

async function withIndexCopy<T>(dir: string, original: string, work: (env: Record<string, string>) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), "comet-index-"))
  const index = join(scratch, "index")
  const env = { GIT_INDEX_FILE: index }
  try {
    let copied = false
    try {
      const source = isAbsolute(original) ? original : join(dir, original)
      // A copy of the user's index keeps Git's file-stat cache, so `add` hashes only changed files.
      await copyFile(source, index)
      const { mtimeMs } = await stat(source)
      // Dating the copy a second before its source makes Git re-check those files.
      const backdated = new Date(mtimeMs - 1000)
      await utimes(index, backdated, backdated)
      copied = true
    } catch {
      await git(dir, ["read-tree", "--empty"], { env, signal })
    }
    if (signal?.aborted) throw abortError("snapshot")
    if (copied) await unhide(dir, env, signal).catch(() => undefined)
    if (signal?.aborted) throw abortError("snapshot")
    return await work(env)
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function addAll(dir: string, env: Record<string, string>, signal?: AbortSignal): Promise<string[]> {
  let warnings = ""
  const add = (flags: string[], without: readonly string[]) => git(dir, ["-c", "core.safecrlf=false", "add", "-A", ...flags, "--", ...comparable(without)], { env: { ...env, ...PLAIN_WORDS }, onErrors: (text) => (warnings = text), signal })
  try {
    await add([], [])
    return await unreadableFolders(dir, warnings, signal)
  } catch (error) {
    if (!(error instanceof GitError)) throw error
  }
  const folders = await unreadableFolders(dir, warnings, signal)
  await add(["--ignore-errors"], folders).catch((error) => {
    if (!(error instanceof GitError) || error.code !== LEFT_FILES_OUT) throw error
  })
  const left = await git(dir, ["ls-files", "-z", "--full-name", "--modified", "--others", "--exclude-standard"], { env, signal })
  return [...new Set([...left.split("\0").filter(Boolean).map((path) => path.replace(/\/$/, "")), ...folders])]
}

async function unreadableFolders(dir: string, warnings: string, signal?: AbortSignal): Promise<string[]> {
  const named = [...warnings.matchAll(NOT_READ)].map(([, listed, entered, path]) => listed ?? entered ?? dirname(path!))
  if (!named.length) return []
  const root = (await git(dir, ["rev-parse", "--show-toplevel"], { signal })).replace(/\n$/, "")
  return [...new Set(named)].filter((folder) => folder !== "." && existsSync(join(root, folder)) && !readable(join(root, folder)))
}

function readable(folder: string): boolean {
  try {
    accessSync(folder, constants.R_OK | constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function unhide(dir: string, env: Record<string, string>, signal?: AbortSignal) {
  const assumed: string[] = []
  const skipped: string[] = []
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
  for (const [flag, paths] of [["--no-assume-unchanged", assumed], ["--no-skip-worktree", skipped]] as const) {
    if (paths.length) await git(dir, ["update-index", flag, "-z", "--stdin"], { env, input: paths.join("\0"), signal })
  }
}

export async function headTree(dir: string, signal?: AbortSignal): Promise<string | undefined> {
  // An aborted read throws, so it never reads as "no repo".
  const unlessAborted = <T>(fallback: T) => (error: unknown): T => {
    if (signal?.aborted) throw error
    return fallback
  }
  const [inRepo, tree] = await Promise.all([
    git(dir, ["rev-parse", "--git-dir"], { signal }).then(() => true, unlessAborted(false)),
    git(dir, ["rev-parse", "HEAD^{tree}"], { signal }).then((out) => out.trim(), unlessAborted(EMPTY_TREE)),
  ])
  return inRepo ? tree : undefined
}

export async function branchBase(dir: string, signal?: AbortSignal): Promise<string | undefined> {
  // An aborted read throws, so it never reads as "no default branch".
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

// Checkpoint refs are per Comet instance, so one never removes another's.
const refPrefix = () => `refs/comet/${instanceName()}/checkpoints/`

const backupRefPrefix = () => `refs/comet/${instanceName()}/restore-backups/`

async function createCheckpointCommit(dir: string, title: string): Promise<string | undefined> {
  const [index, head] = await Promise.all([
    userIndex(dir),
    git(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]).then((out) => out.trim(), () => ""),
  ])
  if (index === undefined) return undefined
  // Checkpoints and pre-restore backups must capture edits written up to this call, never an earlier in-flight snapshot.
  const { tree, skipped } = await takeSnapshot(dir, index, { fresh: true })
  const message = skipped.length ? `${title}\n\n${JSON.stringify(skipped)}` : title
  return (await git(dir, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-F", "-"], { env: CHECKPOINT_AUTHOR, input: message })).trim()
}

export async function capture(dir: string): Promise<string | undefined> {
  const commit = await createCheckpointCommit(dir, CHECKPOINT_TITLE)
  if (!commit) return undefined
  await git(dir, ["update-ref", `${refPrefix()}${commit}`, commit])
  return commit
}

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

const MAX_CLEAN_PASSES = 5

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

export function captureWithin(dir: string, ms: number): Promise<string | undefined> {
  return Promise.race([capture(dir).catch(() => undefined), Bun.sleep(ms).then(() => undefined)])
}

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

async function keepCheckpoints(dir: string, keep: ReadonlySet<string>): Promise<void> {
  const refs = (await git(dir, ["for-each-ref", "--format=%(refname)", refPrefix()])).split("\n").filter(Boolean)
  const stale = refs.filter((ref) => !keep.has(ref.slice(refPrefix().length)))
  if (stale.length) await git(dir, ["update-ref", "--stdin"], { input: stale.map((ref) => `delete ${ref}\n`).join("") })
}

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
  const written = await writtenPaths(dir, { from, startHead, startedAt, to, endHead }, signal).catch((error) => {
    if (signal?.aborted) throw error
    return new Set<string>()
  })
  return files.filter((file) => written.has(file.path) || (file.previousPath !== undefined && written.has(file.previousPath))).map(withoutPreviousPath)
}

export function checkpointChanges(dir: string, from: string, to: string, signal?: AbortSignal): Promise<FileChange[]> {
  return checkpointEntries(dir, from, to, (fromTree, toTree, skipped) => treeChanges(dir, fromTree, toTree, skipped, signal), signal)
}

export function checkpointSummary(dir: string, from: string, to: string): Promise<ChangedFile[]> {
  return checkpointEntries(dir, from, to, async (fromTree, toTree, skipped) => (await diffEntries(dir, fromTree, toTree, skipped)).map(withoutPatches))
}

async function writtenPaths(dir: string, points: { from: string; startHead: string; startedAt: string; to: string; endHead: string }, signal?: AbortSignal): Promise<Set<string>> {
  const { from, startHead, startedAt, to, endHead } = points
  const lists = await Promise.all([
    pathsOf(dir, ["diff", startHead, from], signal),
    pathsOf(dir, ["diff", endHead, to], signal),
    pathsOf(dir, ["log", "--format=", "--diff-merges=remerge", `--since=@${startedAt}`, `${startHead}..${endHead}`], signal),
  ])
  return new Set(lists.flat())
}

async function pathsOf(dir: string, args: readonly string[], signal?: AbortSignal): Promise<string[]> {
  const output = await git(dir, [...GIT_DEFAULTS, ...args, "--name-only", "-z", "--no-renames", "--no-ext-diff"], { maxBytes: MAX_DIFF_BYTES, signal })
  return output.split("\0").filter(Boolean)
}

const withoutPreviousPath = <T extends { readonly previousPath?: string }>({ previousPath: _previous, ...file }: T): Omit<T, "previousPath"> => file

const withoutPatches = ({ patches: _patches, ...entry }: DiffEntry): Omit<DiffEntry, "patches"> => entry

export interface ChangesWithRev {
  readonly rev?: string
  readonly unchanged: boolean
  readonly files: FileChange[]
}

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

export async function changesSince(dir: string, readBase: (dir: string) => Promise<string | undefined>): Promise<FileChange[]> {
  return (await changesSinceWithRev(dir, readBase)).files
}

export async function uncommittedCounts(dir: string, signal?: AbortSignal): Promise<{ files: number; additions: number; deletions: number } | undefined> {
  const [base, current] = await Promise.all([headTree(dir, signal), snapshot(dir, signal)])
  if (!base || !current) return undefined
  const entries = base === current.tree ? [] : await diffEntries(dir, base, current.tree, current.skipped, signal)
  return { files: entries.length, additions: entries.reduce((sum, entry) => sum + entry.additions, 0), deletions: entries.reduce((sum, entry) => sum + entry.deletions, 0) }
}

export async function uncommittedWork(root: string): Promise<{ files: string[]; repos: string[]; ignored: boolean }> {
  const index = await userIndex(root)
  if (index === undefined) throw new Error(`Git has no working tree at ${root}.`)
  let warnings = ""
  const listed = await withIndexCopy(root, index, (env) =>
    git(root, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"], { env: { ...env, ...PLAIN_WORDS }, onErrors: (text) => (warnings = text) }),
  )
  const [hidden] = await unreadableFolders(root, warnings)
  if (hidden) throw new Error(`Git cannot read ${hidden}.`)
  const entries = listed.split("\0").filter(Boolean).map((entry) => ({ ignored: entry.startsWith("!!"), path: entry.slice(3) }))
  const repos = entries.filter(({ path }) => path.endsWith("/") && existsSync(join(root, path, ".git"))).map(({ path }) => path.slice(0, -1))
  const files = entries.filter(({ ignored, path }) => !ignored && !repos.includes(path.slice(0, -1))).map(({ path }) => path)
  return { files, repos, ignored: entries.some(({ ignored }) => ignored) }
}

type TreeChange = FileChange & { readonly previousPath?: string }

type DiffEntry = Omit<TreeChange, "patch"> & {
  readonly patches: 1 | 2
}

async function treeChanges(dir: string, from: string, to: string, skipped: readonly string[], signal?: AbortSignal): Promise<TreeChange[]> {
  const [entries, patch] = await Promise.all([
    diffEntries(dir, from, to, skipped, signal),
    git(dir, [...GIT_DEFAULTS, "diff", "--no-color", ...DIFF_FLAGS, "--src-prefix=a/", "--dst-prefix=b/", from, to, "--", ...comparable(skipped)], { maxBytes: MAX_DIFF_BYTES, overflow: "truncate", signal }),
  ])
  const chunks = patch.split(/(?<=\n)(?=diff --git )/).filter((chunk) => chunk.startsWith("diff --git "))
  let next = 0
  return entries.map(({ patches, ...entry }) => {
    const filePatch = chunks.slice(next, next + patches).join("")
    next += patches
    return { ...entry, patch: filePatch }
  })
}

async function diffEntries(dir: string, from: string, to: string, skipped: readonly string[], signal?: AbortSignal): Promise<DiffEntry[]> {
  return parseDiff(await git(dir, [...GIT_DEFAULTS, "diff", "--raw", "--numstat", "-z", ...DIFF_FLAGS, from, to, "--", ...comparable(skipped)], { maxBytes: MAX_DIFF_BYTES, signal }))
}

const comparable = (skipped: readonly string[]) => [".", ...skipped.map((path) => `:(top,exclude,literal)${path}`)]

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
