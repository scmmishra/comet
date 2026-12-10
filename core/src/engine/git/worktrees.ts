import type { Worktree, WorktreeLosses } from "@comet/protocol"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statSync } from "node:fs"
import { readdir, rm, rmdir, writeFile } from "node:fs/promises"
import { basename, dirname, join, relative, resolve } from "node:path"
import { uncommittedWork } from "./checkpoints"
import { cometHome } from "../../platform/data-files"
import { errorMessage } from "../../platform/errors"
import { CHECKOUT_TIMEOUT_MS, git } from "./git"

/** New worktrees go under `~/.comet/worktrees/<repo>/`, outside the repo, so its watchers and searches never see them. */
const worktreesHome = () => join(cometHome(), "worktrees")
const BRANCH_PREFIX = "comet/"
const UNNAMED = "worktree"
const NAME_LENGTH = 40
const STARTED_FROM = ["BISECT_START", "rebase-merge/orig-head", "rebase-apply/orig-head"]
const SET_ASIDE = ["rebase-merge/autostash", "rebase-apply/autostash", "MERGE_AUTOSTASH"]
const SUBMODULE_MODE = "160000"

export function mainCheckout(dir: string): string {
  const root = checkoutRoot(dir)
  if (!root) return dir
  const dotGit = join(root, ".git")
  if (!statSync(dotGit).isFile()) return dir
  const gitDir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim()
  if (!gitDir) return dir
  const commonFile = join(resolve(root, gitDir), "commondir")
  if (!existsSync(commonFile)) return dir
  const common = resolve(resolve(root, gitDir), readFileSync(commonFile, "utf8").trim())
  if (basename(common) !== ".git") return dir
  return join(dirname(common), relative(root, dir))
}

export function matchingFolder(project: string, checkout: string): string | undefined {
  const [from, to] = [checkoutRoot(project), checkoutRoot(checkout)]
  if (!from || !to || !samePath(mainCheckout(from), mainCheckout(to))) return undefined
  return join(to, relative(from, project))
}

export const samePath = (a: string, b: string) => a === b || real(a) === real(b)

export function checkoutRoot(dir: string): string | undefined {
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at
    if (dirname(at) === at) return undefined
  }
}

const real = (dir: string) => {
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
}

export async function listWorktrees(dir: string): Promise<Worktree[]> {
  const main = mainCheckout(dir)
  const root = checkoutRoot(main)
  if (!root) return []
  const inside = relative(root, main)
  return (await checkouts(root).catch(() => []))
    .flatMap((checkout, index): Worktree[] => {
      if (checkout.bare || checkout.prunable) return []
      const folder = index === 0 ? main : join(checkout.path, inside)
      return [{ path: samePath(folder, dir) ? dir : folder, main: index === 0, ...(checkout.branch ? { branch: checkout.branch } : {}) }]
    })
    .filter((worktree) => existsSync(worktree.path))
}

interface Checkout {
  readonly path: string
  readonly branch?: string
  readonly bare: boolean
  readonly prunable: boolean
  readonly locked: boolean
}

async function checkouts(root: string): Promise<Checkout[]> {
  return (await git(root, ["worktree", "list", "--porcelain", "-z"]))
    .split("\0\0")
    .filter(Boolean)
    .map((entry) => {
      const fields = new Map(entry.split("\0").map((field) => [field.split(" ", 1)[0]!, field.slice(field.indexOf(" ") + 1)]))
      const branch = fields.get("branch")?.replace(/^refs\/heads\//, "")
      return { path: fields.get("worktree")!, ...(branch ? { branch } : {}), bare: fields.has("bare"), prunable: fields.has("prunable"), locked: fields.has("locked") }
    })
}

export async function createWorktree(dir: string, words: string, hookFailed: (detail: string) => void): Promise<string> {
  const main = mainCheckout(dir)
  const root = checkoutRoot(main)
  if (!root) throw new Error("Comet can make a worktree only in a Git repo.")
  const inside = relative(root, main)
  if (inside) await git(dir, ["rev-parse", "--verify", "--quiet", "HEAD:./"]).catch(() => Promise.reject(new Error(`A new worktree would not have ${inside}, since the folder is not committed.`)))
  const { branch, path } = await claimName(root, slug(words || UNNAMED))
  try {
    await git(dir, ["worktree", "add", "-b", branch, path, "HEAD"], { timeoutMs: CHECKOUT_TIMEOUT_MS })
  } catch (error) {
    if (takeBack(path)) throw error
    if (!(await isComplete(root, path, branch))) throw new Error(`The worktree stays at ${path}, but it cannot be used. ${errorMessage(error)}`)
    hookFailed(errorMessage(error))
  }
  return join(path, inside)
}

async function isComplete(root: string, path: string, branch: string): Promise<boolean> {
  try {
    const made = (await checkouts(root)).find((checkout) => samePath(checkout.path, path))
    return made?.branch === branch && (await git(path, ["status", "--porcelain", "--untracked-files=no"])) === ""
  } catch {
    return false
  }
}

export function isInside(folder: string, dir: string): boolean {
  for (let at = real(resolve(dir)); ; at = dirname(at)) {
    if (samePath(at, folder)) return true
    if (dirname(at) === at) return false
  }
}

export async function worktreeLosses(dir: string): Promise<WorktreeLosses> {
  const root = checkoutRoot(dir) ?? dir
  const [work, branch] = await Promise.all([allWork(root).catch(() => undefined), checkedOutBranch(root)])
  const commits = branch === undefined ? await strandedCommits(root).catch(() => undefined) : undefined
  return {
    ...(work ?? { ignored: false }),
    ...(branch !== undefined ? { branch } : {}),
    ...(commits !== undefined ? { commits } : {}),
  }
}

async function allWork(root: string): Promise<Pick<WorktreeLosses, "uncommitted" | "ignored" | "repos">> {
  const [work, aside, submodules] = await Promise.all([uncommittedWork(root), filesSetAside(root), unsharedSubmodules(root)])
  return { uncommitted: new Set([...work.files, ...aside]).size, ignored: work.ignored, repos: [...work.repos, ...submodules].sort() }
}

async function filesSetAside(root: string): Promise<string[]> {
  const listed = await Promise.all((await namedCommits(root, SET_ASIDE)).map((stash) => git(root, ["diff", "--name-only", "-z", "--no-renames", `${stash}^1`, stash])))
  return listed.flatMap((names) => names.split("\0").filter(Boolean))
}

async function unsharedSubmodules(root: string): Promise<string[]> {
  const staged = (await git(root, ["ls-files", "--stage", "-z"])).split("\0").filter((entry) => entry.startsWith(SUBMODULE_MODE))
  const paths = staged.map((entry) => entry.slice(entry.indexOf("\t") + 1)).filter((path) => existsSync(join(root, path, ".git")))
  const shared = await Promise.all(paths.map((path) => git(join(root, path), ["rev-list", "--count", "HEAD", "--all", "--not", "--remotes"]).then((count) => count.trim() === "0", () => false)))
  return paths.filter((_, index) => !shared[index])
}

async function namedCommits(root: string, names: readonly string[]): Promise<string[]> {
  const gitDir = (await git(root, ["rev-parse", "--absolute-git-dir"])).trim()
  const files = names.map((name) => join(gitDir, name)).filter((path) => existsSync(path))
  return files.map((path) => readFileSync(path, "utf8").trim()).filter((commit) => /^[0-9a-f]{40,}$/.test(commit))
}

async function checkedOutBranch(root: string): Promise<string | undefined> {
  const head = (await git(root, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "")).trim()
  const branch = /^refs\/heads\/(.+)$/.exec(head)?.[1]
  return branch && (await git(root, ["rev-parse", "--verify", "--quiet", head]).then(() => branch, () => undefined))
}

async function strandedCommits(root: string): Promise<number> {
  const starts = await namedCommits(root, STARTED_FROM)
  if (await isUnborn(root)) return 0
  return Number(await git(root, ["rev-list", "--count", "HEAD", ...starts, "--glob=refs/bisect/*", "--not", "--branches", "--tags", "--remotes"]))
}

async function isUnborn(root: string): Promise<boolean> {
  const head = (await git(root, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "")).trim()
  return head !== "" && (await git(root, ["for-each-ref", "--count=1", head])) === ""
}

function lostLink(root: string): boolean {
  const dotGit = join(root, ".git")
  if (!statSync(dotGit).isFile()) return false
  const gitDir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim()
  return !gitDir || !existsSync(resolve(root, gitDir))
}

interface Removable {
  readonly root: string
  readonly main: string
}

export async function requireRemovable(dir: string): Promise<Removable> {
  const root = checkoutRoot(dir)
  if (!root || lostLink(root)) throw new Error(`Git no longer knows ${root ?? dir} as a worktree, so Comet cannot say what is in it. Look through the folder, then delete it yourself.`)
  if (mainCheckout(root) === root) throw new Error("This is the repo's main checkout, not a worktree.")
  const [main, ...linked] = await checkouts(root)
  const worktree = linked.find((checkout) => samePath(checkout.path, root))
  if (!main || !worktree || !lstatSync(join(root, ".git")).isFile()) throw new Error(`Git does not list ${root} as a worktree, so Comet does not delete it.`)
  if (worktree.locked) throw new Error(`The worktree at ${root} is locked. Run git worktree unlock first.`)
  const inside = [main, ...linked].find((checkout) => checkout !== worktree && existsSync(checkout.path) && isInside(root, checkout.path))
  if (inside) throw new Error(`Another checkout is inside this worktree, at ${inside.path}. Remove that one first.`)
  return { root: realpathSync(root), main: main.path }
}

export async function removeWorktree(dir: string) {
  const { root, main } = await requireRemovable(dir)
  const dotGit = join(root, ".git")
  const gitFile = readFileSync(dotGit)
  try {
    // Git forgets a worktree even when it cannot delete its folder, so Comet deletes it. The `.git` file goes last so a partial removal can be retried.
    for (const name of await readdir(root)) if (name !== ".git") await rm(join(root, name), { recursive: true, force: true })
    await rm(dotGit)
    await rmdir(root).catch(async (error) => {
      await writeFile(dotGit, gitFile)
      throw error
    })
  } catch (error) {
    throw new Error(`Comet could not delete all of ${root}. Git still knows the worktree, so you can remove it again. ${errorMessage(error)}`)
  }
  await git(main, ["worktree", "remove", "--force", root]).catch(() => undefined)
}

export function slug(text: string): string {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? []
  let name = ""
  for (const word of words) {
    const next = name ? `${name}-${word}` : word
    if (next.length > NAME_LENGTH) break
    name = next
  }
  return name || crypto.randomUUID().slice(0, 8)
}

async function claimName(root: string, name: string): Promise<{ branch: string; path: string }> {
  const branches = new Set((await git(root, ["branch", "--format=%(refname:short)"]).catch(() => "")).split("\n"))
  const home = join(worktreesHome(), basename(root))
  mkdirSync(home, { recursive: true })
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${name}-${n}`
    const [branch, path] = [`${BRANCH_PREFIX}${candidate}`, join(home, candidate)]
    if (!branches.has(branch) && makeFolder(path)) return { branch, path }
  }
}

// Making the folder first means two worktrees made at once never take the same name.
function makeFolder(path: string): boolean {
  try {
    mkdirSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
}

function takeBack(path: string): boolean {
  try {
    rmdirSync(path)
    return true
  } catch {
    return !existsSync(path)
  }
}
