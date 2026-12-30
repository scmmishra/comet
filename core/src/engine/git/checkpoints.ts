import type { ChangedFile, FileChange } from "@comet/protocol"
import { accessSync, constants, existsSync, mkdirSync } from "node:fs"
import { copyFile, mkdtemp, rm, stat, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { abortError, InFlight } from "../../platform/abort"
import { instanceName } from "../../platform/data-files"
import { git, GitError, type GitOptions } from "./git"

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904", MAX_DIFF_BYTES = 10_000_000, PLAIN_WORDS = { LC_ALL: "C" }
const CHECKPOINT_AUTHOR = { GIT_AUTHOR_NAME: "Comet", GIT_AUTHOR_EMAIL: "comet@localhost", GIT_COMMITTER_NAME: "Comet", GIT_COMMITTER_EMAIL: "comet@localhost" }
const GIT_DEFAULTS = ["-c", "diff.relative=false", "-c", "core.quotePath=false", "-c", "diff.suppressBlankEmpty=false", "-c", "log.showSignature=false"]
const DIFF_FLAGS = ["-M", "--no-ext-diff", "--no-textconv", "--submodule=short"]
const STATUS_OF: Readonly<Record<string, FileChange["status"]>> = { A: "added", C: "added", D: "deleted", R: "renamed", M: "modified", T: "modified" }
const NOT_READ = /^(?:warning: could not open directory '(.*)\/'|warning: unable to access '(.*)\/\.gitignore'|(?!warning: |error: |fatal: )(.+)): Permission denied$/gm
// Checkpoint refs are per Comet instance, so one never removes another's.
const refPrefix = () => `refs/comet/${instanceName()}/checkpoints/`, backupRefPrefix = () => `refs/comet/${instanceName()}/restore-backups/`

let lastBackupStamp = 0
type Snapshot = { readonly tree: string; readonly skipped: readonly string[] }
type TreeChange = FileChange & { readonly previousPath?: string }
type DiffEntry = Omit<TreeChange, "patch"> & { readonly patches: 1 | 2 }
export interface ChangesWithRev { readonly rev?: string; readonly unchanged: boolean; readonly files: FileChange[] }

const catchUnlessAborted = <T>(signal: AbortSignal | undefined, fallback: T) => (error: unknown): T => { if (signal?.aborted) throw error; return fallback }
const gitTrim = (dir: string, args: readonly string[], opts?: GitOptions) => git(dir, args, opts).then((o) => o.trim())
const gitLines = (dir: string, args: readonly string[], sep = "\n", opts?: GitOptions) => git(dir, args, opts).then((o) => o.split(sep).filter(Boolean))
const deleteRefs = (dir: string, refs: readonly string[]) => (refs.length ? git(dir, ["update-ref", "--stdin"], { input: refs.map((r) => `delete ${r}\n`).join("") }) : Promise.resolve())
const comparable = (skipped: readonly string[]) => [".", ...skipped.map((p) => `:(top,exclude,literal)${p}`)]
const withoutPreviousPath = <T extends { readonly previousPath?: string }>({ previousPath: _p, ...file }: T): Omit<T, "previousPath"> => file
const readable = (folder: string) => { try { accessSync(folder, constants.R_OK | constants.X_OK); return true } catch { return false } }
const inflightSnapshots = new InFlight<Snapshot>()
// Folders where a checkpoint outlasted its wait, by that checkpoint. A snapshot that finishes shows that Git can keep up again.
const outlasted = new Map<string, Promise<string | undefined>>()
const keepsUp = (dir: string, late: Promise<string | undefined> | undefined) => { if (late && outlasted.get(dir) === late) outlasted.delete(dir) }
async function takeSnapshot(dir: string, index: string, options?: { readonly signal?: AbortSignal; readonly fresh?: boolean }): Promise<Snapshot> {
  const late = outlasted.get(dir)
  const taken = await inflightSnapshots.run(`${dir}\0${index}`, (ws) => withIndexCopy(dir, index, async (env) => ({ skipped: await addAll(dir, env, ws), tree: await gitTrim(dir, ["write-tree"], { env, signal: ws }) }), ws), { ...options, label: "snapshot" })
  keepsUp(dir, late)
  return taken
}

async function userIndex(dir: string, signal?: AbortSignal): Promise<string | undefined> {
  const [inWorkTree, index] = await gitLines(dir, ["rev-parse", "--is-inside-work-tree", "--git-path", "index"], "\n", { signal }).catch(catchUnlessAborted(signal, [] as string[]))
  return inWorkTree === "true" && index ? index : undefined
}
export async function snapshot(dir: string, signal?: AbortSignal): Promise<Snapshot | undefined> { const i = await userIndex(dir, signal); return i === undefined ? undefined : takeSnapshot(dir, i, { signal }) }

async function withIndexCopy<T>(dir: string, original: string, work: (env: Record<string, string>) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), "comet-index-")), index = join(scratch, "index"), env = { GIT_INDEX_FILE: index }
  try {
    let copied = false
    try {
      const source = isAbsolute(original) ? original : join(dir, original)
      // A copy of the user's index keeps Git's file-stat cache; dating it a second earlier forces Git to re-check racily-clean files.
      await copyFile(source, index)
      const backdated = new Date((await stat(source)).mtimeMs - 1000)
      await utimes(index, backdated, backdated); copied = true
    } catch { await git(dir, ["read-tree", "--empty"], { env, signal }) }
    if (signal?.aborted) throw abortError("snapshot")
    if (copied) await unhide(dir, env, signal).catch(() => undefined)
    if (signal?.aborted) throw abortError("snapshot")
    return await work(env)
  } finally { await rm(scratch, { recursive: true, force: true }).catch(() => undefined) }
}

async function addAll(dir: string, env: Record<string, string>, signal?: AbortSignal): Promise<string[]> {
  let warnings = ""
  const add = (flags: string[], without: readonly string[]) => git(dir, ["-c", "core.safecrlf=false", "add", "-A", ...flags, "--", ...comparable(without)], { env: { ...env, ...PLAIN_WORDS }, onErrors: (t) => (warnings = t), signal })
  try { await add([], []); return await unreadableFolders(dir, warnings, signal) } catch (e) { if (!(e instanceof GitError)) throw e }
  const folders = await unreadableFolders(dir, warnings, signal)
  await add(["--ignore-errors"], folders).catch((e) => { if (!(e instanceof GitError) || e.code !== 1) throw e })
  const left = await gitLines(dir, ["ls-files", "-z", "--full-name", "--modified", "--others", "--exclude-standard"], "\0", { env, signal })
  return [...new Set([...left.map((p) => p.replace(/\/$/, "")), ...folders])]
}

async function unreadableFolders(dir: string, warnings: string, signal?: AbortSignal): Promise<string[]> {
  const named = [...warnings.matchAll(NOT_READ)].map(([, l, e, p]) => l ?? e ?? dirname(p!))
  if (!named.length) return []
  const root = (await git(dir, ["rev-parse", "--show-toplevel"], { signal })).replace(/\n$/, "")
  return [...new Set(named)].filter((f) => f !== "." && existsSync(join(root, f)) && !readable(join(root, f)))
}

async function unhide(dir: string, env: Record<string, string>, signal?: AbortSignal) {
  const assumed: string[] = [], skipped: string[] = []
  for (const entry of await gitLines(dir, ["ls-files", "-v", "-z"], "\0", { env, signal })) {
    const code = entry.charCodeAt(0), path = entry.slice(2)
    if (entry.length <= 2 || code === 72) continue
    if (code >= 97 && code <= 122) assumed.push(path)
    if ((code === 83 || code === 115) && existsSync(join(dir, path))) skipped.push(path)
  }
  for (const [flag, paths] of [["--no-assume-unchanged", assumed], ["--no-skip-worktree", skipped]] as const) if (paths.length) await git(dir, ["update-index", flag, "-z", "--stdin"], { env, input: paths.join("\0"), signal })
}

export async function headTree(dir: string, signal?: AbortSignal): Promise<string | undefined> {
  // An aborted read throws, so it never reads as "no repo".
  const [inRepo, tree] = await Promise.all([git(dir, ["rev-parse", "--git-dir"], { signal }).then(() => true, catchUnlessAborted(signal, false)), gitTrim(dir, ["rev-parse", "HEAD^{tree}"], { signal }).catch(catchUnlessAborted(signal, EMPTY_TREE))])
  return inRepo ? tree : undefined
}

export async function branchBase(dir: string, signal?: AbortSignal): Promise<string | undefined> {
  const orNothing = catchUnlessAborted(signal, ""), remoteHead = await gitTrim(dir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { signal }).catch(orNothing)
  for (const c of [remoteHead, "main", "master"].filter(Boolean)) { const base = await gitTrim(dir, ["merge-base", "HEAD", c], { signal }).catch(orNothing); if (base) return base }
  return headTree(dir, signal)
}

async function createCheckpointCommit(dir: string, title: string): Promise<string | undefined> {
  const [index, head] = await Promise.all([userIndex(dir), gitTrim(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => "")])
  if (index === undefined) return undefined
  // Checkpoints and pre-restore backups must capture edits written up to this call, never an earlier in-flight snapshot.
  const { tree, skipped } = await takeSnapshot(dir, index, { fresh: true })
  return gitTrim(dir, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-F", "-"], { env: CHECKPOINT_AUTHOR, input: skipped.length ? `${title}\n\n${JSON.stringify(skipped)}` : title })
}

export async function capture(dir: string): Promise<string | undefined> { const commit = await createCheckpointCommit(dir, "Comet checkpoint"); if (commit) await git(dir, ["update-ref", `${refPrefix()}${commit}`, commit]); return commit }
/** The checkpoint that outlasted the last wait in a folder, until a snapshot of the folder finishes. It never rejects. */
export const lateCheckpoint = (dir: string): Promise<string | undefined> | undefined => outlasted.get(dir)
/** Gives none at once in a folder where the last wait ran out, since another capture would only compete with that one. */
export async function captureWithin(dir: string, ms: number): Promise<string | undefined> {
  if (outlasted.has(dir)) return undefined
  const checkpoint = capture(dir).catch(() => undefined)
  const inTime = await Promise.race([checkpoint.then((commit) => ({ commit })), Bun.sleep(ms)])
  if (inTime) return inTime.commit
  // The agent starts now and may change files, so the checkpoint is no start any more. It runs on, since the next one is fast once Git has the files.
  outlasted.set(dir, checkpoint)
  void checkpoint.then((commit) => { if (commit) keepsUp(dir, checkpoint) })
  return undefined
}

export async function captureRestoreBackup(dir: string, maxBackups = 20): Promise<string | undefined> {
  const commit = await createCheckpointCommit(dir, "Comet pre-restore backup")
  if (!commit) return undefined
  const stamp = (lastBackupStamp = Math.max(Date.now(), lastBackupStamp + 1))
  await git(dir, ["update-ref", `${backupRefPrefix()}${String(stamp).padStart(15, "0")}-${commit}`, commit])
  if (maxBackups >= 0) { const refs = (await listRestoreBackups(dir)).map((b) => b.ref); await deleteRefs(dir, refs.slice(0, Math.max(0, refs.length - maxBackups))).catch(() => undefined) }
  return commit
}
export const listRestoreBackups = async (dir: string): Promise<{ readonly ref: string; readonly commit: string }[]> =>
  (await gitLines(dir, ["for-each-ref", "--sort=refname", "--format=%(refname)\t%(objectname)", backupRefPrefix()]).catch(() => [] as string[])).map((l) => { const [ref = "", commit = ""] = l.split("\t"); return { ref, commit } })
export async function restoreFromBackup(dir: string, commitPrefix?: string): Promise<{ readonly commit: string; readonly ref: string }> {
  const backups = await listRestoreBackups(dir), prefix = commitPrefix?.trim().toLowerCase()
  if (!backups.length) throw new Error("No pre-restore backup snapshots were found for this repository.")
  let target = backups.at(-1)!
  if (prefix) {
    const matches = backups.filter((b) => b.commit.toLowerCase().startsWith(prefix))
    if (!matches.length) throw new Error(`No pre-restore backup matched "${commitPrefix}".`)
    if (new Set(matches.map((b) => b.commit)).size > 1) throw new Error(`Backup prefix "${commitPrefix}" is ambiguous; pass more characters.`)
    target = matches.at(-1)!
  }
  await restoreCheckpoint(dir, target.commit); return target
}

export async function restoreCheckpoint(dir: string, commit: string): Promise<void> {
  if ((await userIndex(dir)) === undefined) throw new Error("Comet can restore files only inside a Git repository.")
  await git(dir, ["cat-file", "-e", `${commit}^{commit}`]).catch(() => { throw new Error("Comet could not find the Git checkpoint to restore.") })
  const body = await git(dir, ["log", "--no-walk", "--format=%b", commit]), scope = comparable(body.trim() ? (JSON.parse(body) as string[]) : [])
  const gitBool = (k: string) => gitTrim(dir, ["config", "--bool", "--get", k]).then((o) => o === "true", () => false)
  const [tracked, ignoreCase, sparse] = await Promise.all([git(dir, [...GIT_DEFAULTS, "ls-files", "--cached", `--with-tree=${commit}`, "-z", "--", ...scope]), gitBool("core.ignorecase"), gitBool("core.sparsecheckout")])
  if (tracked.length > 0) {
    const restore = [...GIT_DEFAULTS, "restore", "--source", commit, "--worktree", "--staged", ...(sparse ? [] : ["--ignore-skip-worktree-bits"]), "--", ...scope]
    await git(dir, restore)
    if (ignoreCase && (await git(dir, [...GIT_DEFAULTS, "ls-files", "--deleted", "-z", "--", ...scope])).length > 0) await git(dir, restore)
  }
  mkdirSync(dir, { recursive: true })
  for (let pass = 0; pass < 5; pass++) if (!(await git(dir, [...GIT_DEFAULTS, "clean", "-fd", "--", ...scope], { env: PLAIN_WORDS })).trim()) break
  const hasHead = await git(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(() => true, () => false)
  await git(dir, [...GIT_DEFAULTS, ...(hasHead ? ["reset", "--quiet"] : ["rm", "--cached", "-r", "-q", "--ignore-unmatch"]), "--", ...scope])
  mkdirSync(dir, { recursive: true })
}

export async function releaseCheckpoints(threads: readonly { readonly project: string; readonly commits: readonly string[] }[]): Promise<void> {
  const repoOf = new Map(await Promise.all([...new Set(threads.map((t) => t.project))].map(async (p) => [p, await gitTrim(p, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).catch(() => "")] as const)))
  const repos = new Map<string, { readonly dir: string; readonly keep: Set<string> }>()
  for (const { project, commits } of threads) {
    const repo = repoOf.get(project)
    if (repo) { const entry = repos.get(repo) ?? { dir: project, keep: new Set<string>() }; commits.forEach((c) => entry.keep.add(c)); repos.set(repo, entry) }
  }
  const prefix = refPrefix()
  await Promise.all([...repos.values()].map(async ({ dir, keep }) => deleteRefs(dir, (await gitLines(dir, ["for-each-ref", "--format=%(refname)", prefix]).catch(() => [] as string[])).filter((r) => !keep.has(r.slice(prefix.length)))).catch(() => undefined)))
}

async function checkpointEntries<T extends { readonly path: string; readonly previousPath?: string }>(
  dir: string, from: string, to: string, readFiles: (fromTree: string, toTree: string, skipped: readonly string[]) => Promise<readonly T[]>, signal?: AbortSignal,
): Promise<Omit<T, "previousPath">[]> {
  const [first, last] = (await git(dir, ["log", "--no-walk=unsorted", "-z", "--format=%P %ct%n%b", from, to], { signal })).split("\0").map((e) => {
    const [info = "", body = ""] = e.split("\n"), [head = "", at = ""] = info.split(" ")
    return { head, at, skipped: body ? (JSON.parse(body) as string[]) : [] }
  })
  const [startHead, startedAt, endHead] = [first?.head ?? "", first?.at ?? "", last?.head ?? ""]
  const files = await readFiles(`${from}^{tree}`, `${to}^{tree}`, [...(first?.skipped ?? []), ...(last?.skipped ?? [])])
  if (!startHead || !endHead || startHead === endHead) return files.map(withoutPreviousPath)
  const pathsOf = (args: readonly string[]) => gitLines(dir, [...GIT_DEFAULTS, ...args, "--name-only", "-z", "--no-renames", "--no-ext-diff"], "\0", { maxBytes: MAX_DIFF_BYTES, signal })
  const written = await Promise.all([pathsOf(["diff", startHead, from]), pathsOf(["diff", endHead, to]), pathsOf(["log", "--format=", "--diff-merges=remerge", `--since=@${startedAt}`, `${startHead}..${endHead}`])])
    .then((lists) => new Set(lists.flat()), catchUnlessAborted(signal, new Set<string>()))
  return files.filter((f) => written.has(f.path) || (f.previousPath !== undefined && written.has(f.previousPath))).map(withoutPreviousPath)
}

export const checkpointChanges = (dir: string, from: string, to: string, signal?: AbortSignal): Promise<FileChange[]> => checkpointEntries(dir, from, to, (a, b, s) => treeChanges(dir, a, b, s, signal), signal)
export const checkpointSummary = (dir: string, from: string, to: string): Promise<ChangedFile[]> => checkpointEntries(dir, from, to, async (a, b, s) => (await diffEntries(dir, a, b, s)).map(({ patches: _p, ...e }) => e))
export const changesSince = async (dir: string, readBase: (dir: string) => Promise<string | undefined>): Promise<FileChange[]> => (await changesSinceWithRev(dir, readBase)).files
export async function changesSinceWithRev(dir: string, readBase: (dir: string, signal?: AbortSignal) => Promise<string | undefined>, knownRev?: string, signal?: AbortSignal): Promise<ChangesWithRev> {
  const [base, current] = await Promise.all([readBase(dir, signal), snapshot(dir, signal)])
  if (!base || !current) return { rev: "empty", unchanged: knownRev === "empty", files: [] }
  const rev = `${base}:${current.tree}${current.skipped.length ? `:${current.skipped.join(",")}` : ""}`
  return knownRev && knownRev === rev ? { rev, unchanged: true, files: [] } : { rev, unchanged: false, files: current.tree === base ? [] : (await treeChanges(dir, base, current.tree, current.skipped, signal)).map(withoutPreviousPath) }
}
export async function uncommittedCounts(dir: string, signal?: AbortSignal): Promise<{ files: number; additions: number; deletions: number } | undefined> {
  const [base, current] = await Promise.all([headTree(dir, signal), snapshot(dir, signal)])
  if (!base || !current) return undefined
  const entries = base === current.tree ? [] : await diffEntries(dir, base, current.tree, current.skipped, signal)
  return { files: entries.length, additions: entries.reduce((s, e) => s + e.additions, 0), deletions: entries.reduce((s, e) => s + e.deletions, 0) }
}

export async function uncommittedWork(root: string): Promise<{ files: string[]; repos: string[]; ignored: boolean }> {
  const index = await userIndex(root)
  if (index === undefined) throw new Error(`Git has no working tree at ${root}.`)
  let warnings = ""
  const listed = await withIndexCopy(root, index, (env) => gitLines(root, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"], "\0", { env: { ...env, ...PLAIN_WORDS }, onErrors: (t) => (warnings = t) }))
  const [hidden] = await unreadableFolders(root, warnings)
  if (hidden) throw new Error(`Git cannot read ${hidden}.`)
  const entries = listed.map((e) => ({ ignored: e.startsWith("!!"), path: e.slice(3) }))
  const repos = entries.filter(({ path }) => path.endsWith("/") && existsSync(join(root, path, ".git"))).map(({ path }) => path.slice(0, -1))
  return { files: entries.filter(({ ignored, path }) => !ignored && !repos.includes(path.slice(0, -1))).map(({ path }) => path), repos, ignored: entries.some((e) => e.ignored) }
}

async function treeChanges(dir: string, from: string, to: string, skipped: readonly string[], signal?: AbortSignal): Promise<TreeChange[]> {
  const [entries, patch] = await Promise.all([diffEntries(dir, from, to, skipped, signal), git(dir, [...GIT_DEFAULTS, "diff", "--no-color", ...DIFF_FLAGS, "--src-prefix=a/", "--dst-prefix=b/", from, to, "--", ...comparable(skipped)], { maxBytes: MAX_DIFF_BYTES, overflow: "truncate", signal })])
  const chunks = patch.split(/(?<=\n)(?=diff --git )/).filter((c) => c.startsWith("diff --git "))
  let next = 0
  return entries.map(({ patches, ...entry }) => ({ ...entry, patch: chunks.slice(next, (next += patches)).join("") }))
}

async function diffEntries(dir: string, from: string, to: string, skipped: readonly string[], signal?: AbortSignal): Promise<DiffEntry[]> {
  const fields = (await git(dir, [...GIT_DEFAULTS, "diff", "--raw", "--numstat", "-z", ...DIFF_FLAGS, from, to, "--", ...comparable(skipped)], { maxBytes: MAX_DIFF_BYTES, signal })).split("\0")
  const raw: { status: string; path: string; previousPath?: string }[] = []
  let i = 0
  for (; fields[i]?.startsWith(":"); ) {
    const status = fields[i]!.split(" ").at(-1)!, moved = status[0] === "R" || status[0] === "C"
    raw.push(moved ? { status, previousPath: fields[i + 1]!, path: fields[i + 2]! } : { status, path: fields[i + 1]! })
    i += moved ? 3 : 2
  }
  return raw.map(({ status, path, previousPath }) => {
    const [added, removed] = fields[i]!.split("\t"), letter = status[0]!
    i += previousPath === undefined ? 1 : 3
    return { path, status: STATUS_OF[letter] ?? "modified", additions: Number(added) || 0, deletions: Number(removed) || 0, patches: letter === "T" ? 2 : 1, ...(previousPath !== undefined && letter !== "C" ? { previousPath } : {}) }
  })
}
