import type { Worktree, WorktreeLosses } from "@comet/protocol"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync } from "node:fs"
import { readdir, rm, rmdir, writeFile } from "node:fs/promises"
import { basename, join, relative } from "node:path"
import { checkoutRoot, isInside, linkedGitDir, mainCheckout, samePath } from "../../platform/checkouts"
import { cometHome } from "../../platform/data-files"
import { errorMessage } from "../../platform/errors"
import { uncommittedWork } from "./checkpoints"
import { CHECKOUT_TIMEOUT_MS, git } from "./git"
import { deleteMoved, forgetWorktree, moveAway, type Removable } from "./removals"

/** New worktrees go under `~/.comet/worktrees/<repo>/`, outside the repo, so its watchers and searches never see them. */
const worktreesHome = () => join(cometHome(), "worktrees")
const STARTED_FROM = ["BISECT_START", "rebase-merge/orig-head", "rebase-apply/orig-head"], SET_ASIDE = ["rebase-merge/autostash", "rebase-apply/autostash", "MERGE_AUTOSTASH"]
const gitTrim = (dir: string, args: readonly string[]) => git(dir, args).then((o) => o.trim())
async function checkouts(root: string) {
  return (await git(root, ["worktree", "list", "--porcelain", "-z"])).split("\0\0").filter(Boolean).map((entry) => {
    const fields = new Map(entry.split("\0").map((f) => [f.split(" ", 1)[0]!, f.slice(f.indexOf(" ") + 1)])), branch = fields.get("branch")?.replace(/^refs\/heads\//, "")
    return { path: fields.get("worktree")!, ...(branch ? { branch } : {}), bare: fields.has("bare"), prunable: fields.has("prunable"), locked: fields.has("locked") }
  })
}
export async function listWorktrees(dir: string): Promise<Worktree[]> {
  const main = mainCheckout(dir), root = checkoutRoot(main)
  if (!root) return []
  const inside = relative(root, main)
  return (await checkouts(root).catch(() => [])).flatMap((c, i): Worktree[] => { const f = i === 0 ? main : join(c.path, inside); return c.bare || c.prunable ? [] : [{ path: samePath(f, dir) ? dir : f, main: i === 0, ...(c.branch ? { branch: c.branch } : {}) }] }).filter((w) => existsSync(w.path))
}

export async function createWorktree(dir: string, words: string, hookFailed: (detail: string) => void): Promise<string> {
  const main = mainCheckout(dir), root = checkoutRoot(main)
  if (!root) throw new Error("Comet can make a worktree only in a Git repo.")
  const inside = relative(root, main)
  if (inside) await git(dir, ["rev-parse", "--verify", "--quiet", "HEAD:./"]).catch(() => Promise.reject(new Error(`A new worktree would not have ${inside}, since the folder is not committed.`)))
  const { branch, path } = await claimName(root, slug(words || "worktree"))
  try { await git(dir, ["worktree", "add", "-b", branch, path, "HEAD"], { timeoutMs: CHECKOUT_TIMEOUT_MS }) } catch (error) {
    let removed = false
    try { rmdirSync(path); removed = true } catch { removed = !existsSync(path) }
    if (removed) throw error
    const complete = await checkouts(root).then(async (l) => l.find((c) => samePath(c.path, path))?.branch === branch && (await git(path, ["status", "--porcelain", "--untracked-files=no"])) === "").catch(() => false)
    if (!complete) throw new Error(`The worktree stays at ${path}, but it cannot be used. ${errorMessage(error)}`)
    hookFailed(errorMessage(error))
  }
  return join(path, inside)
}

export async function worktreeLosses(dir: string): Promise<WorktreeLosses> {
  const root = checkoutRoot(dir) ?? dir
  const named = async (names: readonly string[]) => { const gd = await gitTrim(root, ["rev-parse", "--absolute-git-dir"]); return names.map((n) => join(gd, n)).filter(existsSync).map((p) => readFileSync(p, "utf8").trim()).filter((c) => /^[0-9a-f]{40,}$/.test(c)) }
  const [work, head] = await Promise.all([
    Promise.all([
      uncommittedWork(root),
      named(SET_ASIDE).then((s) => Promise.all(s.map((c) => git(root, ["diff", "--name-only", "-z", "--no-renames", `${c}^1`, c])))).then((l) => l.flatMap((n) => n.split("\0").filter(Boolean))),
      git(root, ["ls-files", "--stage", "-z"]).then(async (out) => {
        const paths = out.split("\0").filter((e) => e.startsWith("160000")).map((e) => e.slice(e.indexOf("\t") + 1)).filter((p) => existsSync(join(root, p, ".git")))
        const shared = await Promise.all(paths.map((p) => gitTrim(join(root, p), ["rev-list", "--count", "HEAD", "--all", "--not", "--remotes"]).then((c) => c === "0", () => false)))
        return paths.filter((_, i) => !shared[i])
      }),
    ]).then(([w, aside, subs]) => ({ uncommitted: new Set([...w.files, ...aside]).size, ignored: w.ignored, repos: [...w.repos, ...subs].sort() }), () => undefined),
    gitTrim(root, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => ""),
  ])
  const hasRef = head !== "" && (await git(root, ["for-each-ref", "--count=1", head]).catch(() => "")) !== ""
  const branch = hasRef ? /^refs\/heads\/(.+)$/.exec(head)?.[1] : undefined
  const commits = branch !== undefined ? undefined : head !== "" && !hasRef ? 0
    : await named(STARTED_FROM).then((s) => git(root, ["rev-list", "--count", "HEAD", ...s, "--glob=refs/bisect/*", "--not", "--branches", "--tags", "--remotes"]).then(Number)).catch(() => undefined)
  return { ...(work ?? { ignored: false }), ...(branch !== undefined ? { branch } : {}), ...(commits !== undefined ? { commits } : {}) }
}

export async function requireRemovable(dir: string): Promise<Removable> {
  const root = checkoutRoot(dir), link = root ? linkedGitDir(root) : undefined
  if (!root || (link?.isFile && (!link.gitDir || !existsSync(link.gitDir)))) throw new Error(`Git no longer knows ${root ?? dir} as a worktree, so Comet cannot say what is in it. Look through the folder, then delete it yourself.`)
  if (mainCheckout(root) === root) throw new Error("This is the repo's main checkout, not a worktree.")
  const [main, ...linked] = await checkouts(root), worktree = linked.find((c) => samePath(c.path, root))
  if (!main || !worktree || !lstatSync(join(root, ".git")).isFile()) throw new Error(`Git does not list ${root} as a worktree, so Comet does not delete it.`)
  if (worktree.locked) throw new Error(`The worktree at ${root} is locked. Run git worktree unlock first.`)
  const inside = [main, ...linked].find((c) => c !== worktree && existsSync(c.path) && isInside(root, c.path))
  if (inside) throw new Error(`Another checkout is inside this worktree, at ${inside.path}. Remove that one first.`)
  return { root: realpathSync(root), main: main.path }
}

const removing = new Set<string>()
/** Whether a folder is in a worktree that goes now, so no work may start there. */
export const isBeingRemoved = (dir: string) => [...removing].some((root) => isInside(root, dir))
/** Settles once the worktree is gone from its place and from Git. Its files may still be on the disk for a while. */
export async function removeWorktree(worktree: Removable, leftOver: (detail: string) => void) {
  const { root } = worktree
  if (removing.has(root)) throw new Error(`Comet is already removing the worktree at ${root}.`)
  removing.add(root)
  try {
    const moved = await moveAway(worktree)
    if (!moved) await deleteCheckout(root)
    await forgetWorktree(worktree)
    if (existsSync(root)) leftOver(`Another program made ${root} again, so Git may still list the worktree. Stop that program, delete the folder, then run git worktree prune.`)
    if (moved) void deleteMoved(moved).catch((error) => leftOver(`Files that could not be deleted are in ${moved}. Comet tries again when its core next starts. ${errorMessage(error)}`))
  } finally { removing.delete(root) }
}
async function deleteCheckout(root: string) {
  const dotGit = join(root, ".git"), gitFile = readFileSync(dotGit)
  try {
    // Git forgets a worktree even when it cannot delete its folder, so Comet deletes it. The `.git` file goes last so a partial removal can be retried.
    for (const name of await readdir(root)) if (name !== ".git") await rm(join(root, name), { recursive: true, force: true })
    await rm(dotGit); await rmdir(root).catch(async (error) => { await writeFile(dotGit, gitFile); throw error })
  } catch (error) { throw new Error(`Comet could not delete all of ${root}. Git still knows the worktree, so you can remove it again. ${errorMessage(error)}`) }
}

export function slug(text: string): string {
  let name = ""
  for (const w of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) { const next = name ? `${name}-${w}` : w; if (next.length > 40) break; name = next }
  return name || crypto.randomUUID().slice(0, 8)
}
async function claimName(root: string, name: string): Promise<{ branch: string; path: string }> {
  const branches = new Set((await git(root, ["branch", "--format=%(refname:short)"]).catch(() => "")).split("\n")), home = join(worktreesHome(), basename(root))
  mkdirSync(home, { recursive: true })
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${name}-${n}`, [branch, path] = [`comet/${candidate}`, join(home, candidate)]
    if (branches.has(branch)) continue
    // Making the folder first means two worktrees made at once never take the same name.
    try { mkdirSync(path); return { branch, path } } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
  }
}
