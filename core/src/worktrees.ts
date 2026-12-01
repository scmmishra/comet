import type { CoreMessage, Worktree } from "@comet/protocol"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statSync } from "node:fs"
import { readdir, rm, rmdir, writeFile } from "node:fs/promises"
import { basename, dirname, join, relative, resolve } from "node:path"
import { uncommittedWork } from "./checkpoints"
import { cometHome } from "./data-files"
import { errorMessage } from "./errors"
import { CHECKOUT_TIMEOUT_MS, git } from "./git"

/**
 * Git worktrees: more checkouts of one repo, each in its own folder and on its own branch. A tab works in
 * one folder, so a tab in a worktree works there like in any other project. This module finds a folder's
 * main checkout, and creates, lists and removes worktrees.
 */

/** New worktrees go under `~/.comet/worktrees/<repo>/`, outside the repo, so its watchers and searches never see them. */
const worktreesHome = () => join(cometHome(), "worktrees")
/** Every branch Comet makes for a new worktree starts with this. */
const BRANCH_PREFIX = "comet/"
/** What a worktree is named after when the message it is for has no words, such as one with only an image. */
const UNNAMED = "worktree"
/** A branch name from a message keeps this many characters at most. */
const NAME_LENGTH = 40
/** Files in a worktree's Git folder that name the commit a bisect or a rebase started from. HEAD may no longer reach it. */
const STARTED_FROM = ["BISECT_START", "rebase-merge/orig-head", "rebase-apply/orig-head"]
/** Files in a worktree's Git folder that name the edits a rebase, a pull or a merge set aside. No ref keeps them. */
const SET_ASIDE = ["rebase-merge/autostash", "rebase-apply/autostash", "MERGE_AUTOSTASH"]
/** The mode Git gives a submodule in its index. */
const SUBMODULE_MODE = "160000"

/**
 * The folder in the main checkout that matches `dir`. A folder in a worktree, or a subfolder of one, has
 * one in the main checkout. Any other folder is its own. It reads Git's files, not Git, so a tab's save
 * can call it. A worktree's `.git` is a file that points into the main checkout's `.git/worktrees/`.
 */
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
  // A bare repo's worktrees have no main checkout.
  if (basename(common) !== ".git") return dir
  return join(dirname(common), relative(root, dir))
}

/**
 * The folder in `checkout`'s checkout of the repo that matches `project`, such as the same subfolder in a
 * worktree. Undefined when `checkout` is not a checkout of `project`'s repo.
 */
export function matchingFolder(project: string, checkout: string): string | undefined {
  const [from, to] = [checkoutRoot(project), checkoutRoot(checkout)]
  if (!from || !to || !samePath(mainCheckout(from), mainCheckout(to))) return undefined
  return join(to, relative(from, project))
}

/** Whether two paths name one folder, though one may go through a link, as /tmp does on a Mac. */
export const samePath = (a: string, b: string) => a === b || real(a) === real(b)

/** The root of the checkout `dir` is in: the nearest folder at or above it that holds a `.git`. Undefined outside a repo. */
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

/**
 * The checkouts of `dir`'s repo, the main checkout first, as Git lists them. Each `path` is the folder
 * in that checkout that matches `dir`. A worktree whose folder is gone is left out.
 */
export async function listWorktrees(dir: string): Promise<Worktree[]> {
  const main = mainCheckout(dir)
  const root = checkoutRoot(main)
  if (!root) return []
  const inside = relative(root, main)
  return (await checkouts(root).catch(() => []))
    .flatMap((checkout, index): Worktree[] => {
      if (checkout.bare || checkout.prunable) return []
      const folder = index === 0 ? main : join(checkout.path, inside)
      // The folder asked about keeps the caller's spelling, so it matches the tab that works there.
      return [{ path: samePath(folder, dir) ? dir : folder, main: index === 0, ...(checkout.branch ? { branch: checkout.branch } : {}) }]
    })
    .filter((worktree) => existsSync(worktree.path))
}

/** One checkout as Git lists it. `path` is its root. */
interface Checkout {
  readonly path: string
  readonly branch?: string
  readonly bare: boolean
  readonly prunable: boolean
  readonly locked: boolean
}

/** The checkouts of the repo `root` is in, the main checkout first. It throws with Git's message when Git fails. */
async function checkouts(root: string): Promise<Checkout[]> {
  return (await git(root, ["worktree", "list", "--porcelain", "-z"]))
    .split("\0\0")
    .filter(Boolean)
    .map((entry) => {
      // Each field is its name, and after a space its value when it has one.
      const fields = new Map(entry.split("\0").map((field) => [field.split(" ", 1)[0]!, field.slice(field.indexOf(" ") + 1)]))
      const branch = fields.get("branch")?.replace(/^refs\/heads\//, "")
      return { path: fields.get("worktree")!, ...(branch ? { branch } : {}), bare: fields.has("bare"), prunable: fields.has("prunable"), locked: fields.has("locked") }
    })
}

/**
 * Makes a worktree for `dir`'s repo, on a new branch from what `dir` has checked out. The branch is named
 * from `words`, such as the thread's first message, under `comet/`. Returns the folder in the new worktree
 * that matches `dir`. Git also fails when the repo's post-checkout hook does, after the worktree is made.
 * One that is complete is used, and `hookFailed` gets Git's message. One that cannot be used stays: only the
 * user knows whether something is in it.
 */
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

/** Whether Git lists `path` as a worktree on `branch`, with every tracked file checked out as it was committed. */
async function isComplete(root: string, path: string, branch: string): Promise<boolean> {
  try {
    const made = (await checkouts(root)).find((checkout) => samePath(checkout.path, path))
    return made?.branch === branch && (await git(path, ["status", "--porcelain", "--untracked-files=no"])) === ""
  } catch {
    return false
  }
}

/** Whether `dir` is `folder` or in it. A `dir` that is gone counts by its path. */
export function isInside(folder: string, dir: string): boolean {
  for (let at = real(resolve(dir)); ; at = dirname(at)) {
    if (samePath(at, folder)) return true
    if (dirname(at) === at) return false
  }
}

/** What `worktree.losses` tells the app. */
type WorktreeLosses = Omit<Extract<CoreMessage, { type: "worktree.losses" }>, "type" | "tabId">

/**
 * What removing the worktree `dir` is in would delete for good: how many files in all of the worktree have
 * uncommitted work, or no count when Git cannot say, whether files that Git ignores go too, and the repos
 * inside it, which go with all they hold. Commits go only on a detached HEAD, so on a branch it names the
 * branch, and otherwise it counts them when Git can.
 */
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

/** The worktree's uncommitted files, with those set aside, and the repos inside it. It throws when Git cannot say. */
async function allWork(root: string): Promise<Pick<WorktreeLosses, "uncommitted" | "ignored" | "repos">> {
  const [work, aside, submodules] = await Promise.all([uncommittedWork(root), filesSetAside(root), unsharedSubmodules(root)])
  return { uncommitted: new Set([...work.files, ...aside]).size, ignored: work.ignored, repos: [...work.repos, ...submodules].sort() }
}

/** The files whose edits Git set aside, which are in no working tree until it puts them back. */
async function filesSetAside(root: string): Promise<string[]> {
  const listed = await Promise.all((await namedCommits(root, SET_ASIDE)).map((stash) => git(root, ["diff", "--name-only", "-z", "--no-renames", `${stash}^1`, stash])))
  return listed.flatMap((names) => names.split("\0").filter(Boolean))
}

/** The submodules that hold commits their remote does not have. A worktree has its own copy of each, which goes with it. */
async function unsharedSubmodules(root: string): Promise<string[]> {
  const staged = (await git(root, ["ls-files", "--stage", "-z"])).split("\0").filter((entry) => entry.startsWith(SUBMODULE_MODE))
  const paths = staged.map((entry) => entry.slice(entry.indexOf("\t") + 1)).filter((path) => existsSync(join(root, path, ".git")))
  const shared = await Promise.all(paths.map((path) => git(join(root, path), ["rev-list", "--count", "HEAD", "--all", "--not", "--remotes"]).then((count) => count.trim() === "0", () => false)))
  return paths.filter((_, index) => !shared[index])
}

/** The commits that files in the worktree's Git folder name, of those that exist. */
async function namedCommits(root: string, names: readonly string[]): Promise<string[]> {
  const gitDir = (await git(root, ["rev-parse", "--absolute-git-dir"])).trim()
  const files = names.map((name) => join(gitDir, name)).filter((path) => existsSync(path))
  return files.map((path) => readFileSync(path, "utf8").trim()).filter((commit) => /^[0-9a-f]{40,}$/.test(commit))
}

/** The branch HEAD names. Undefined on a detached HEAD, on a branch with no commit, which is no branch yet, and when Git fails. So no branch is said to stay that does not. */
async function checkedOutBranch(root: string): Promise<string | undefined> {
  const head = (await git(root, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "")).trim()
  const branch = /^refs\/heads\/(.+)$/.exec(head)?.[1]
  return branch && (await git(root, ["rev-parse", "--verify", "--quiet", head]).then(() => branch, () => undefined))
}

/** How many commits of the worktree no branch, tag or remote branch has. It throws when Git cannot say. */
async function strandedCommits(root: string): Promise<number> {
  // A bisect that started on a branch names the branch, which keeps its commits.
  const starts = await namedCommits(root, STARTED_FROM)
  // A branch with no commit yet has no HEAD to count from.
  if (await isUnborn(root)) return 0
  const count = (await git(root, ["rev-list", "--count", "HEAD", ...starts, "--glob=refs/bisect/*", "--not", "--branches", "--tags", "--remotes"])).trim()
  if (!/^\d+$/.test(count)) throw new Error("Git gave no count of commits.")
  return Number(count)
}

/** Whether HEAD names a branch that has no commit yet. It throws when Git cannot say. */
async function isUnborn(root: string): Promise<boolean> {
  const head = (await git(root, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "")).trim()
  return head !== "" && (await git(root, ["for-each-ref", "--count=1", head])) === ""
}

/** Whether a folder's `.git` file points to a Git folder that is gone, such as after a removal that Git did not finish. */
function lostLink(root: string): boolean {
  const dotGit = join(root, ".git")
  if (!statSync(dotGit).isFile()) return false
  const gitDir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim()
  return !gitDir || !existsSync(resolve(root, gitDir))
}

/** A worktree Comet may delete, by the path of its folder with no links in it. `main` is its repo's main checkout. */
interface Removable {
  readonly root: string
  readonly main: string
}

/** The worktree `dir` is in. It throws, with why, when Comet must not delete it: it is a main checkout, Git does not list it, it is locked or another checkout is inside it. */
export async function requireRemovable(dir: string): Promise<Removable> {
  const root = checkoutRoot(dir)
  if (!root || lostLink(root)) throw new Error(`Git no longer knows ${root ?? dir} as a worktree, so Comet cannot say what is in it. Look through the folder, then delete it yourself.`)
  if (mainCheckout(root) === root) throw new Error("This is the repo's main checkout, not a worktree.")
  const [main, ...linked] = await checkouts(root)
  const worktree = linked.find((checkout) => samePath(checkout.path, root))
  // A copy of a worktree's folder still names the worktree it was copied from.
  if (!main || !worktree || !lstatSync(join(root, ".git")).isFile()) throw new Error(`Git does not list ${root} as a worktree, so Comet does not delete it.`)
  if (worktree.locked) throw new Error(`The worktree at ${root} is locked. Run git worktree unlock first.`)
  const inside = [main, ...linked].find((checkout) => checkout !== worktree && existsSync(checkout.path) && isInside(root, checkout.path))
  if (inside) throw new Error(`Another checkout is inside this worktree, at ${inside.path}. Remove that one first.`)
  return { root: realpathSync(root), main: main.path }
}

/**
 * Removes the worktree `dir` is in, and whatever is uncommitted in it, since the user confirmed. Its branch
 * stays, so work committed on one is kept. The main checkout is never removed.
 *
 * Git forgets a worktree even when it cannot delete all of its folder, and nothing can then remove the rest.
 * So Comet deletes the folder itself, after T3 Code. The `.git` file goes last, and Git forgets the worktree
 * after that. A removal that stops partway can be tried again. `rm` deletes a link and not what it leads to.
 */
export async function removeWorktree(dir: string) {
  const { root, main } = await requireRemovable(dir)
  const dotGit = join(root, ".git")
  const gitFile = readFileSync(dotGit)
  try {
    for (const name of await readdir(root)) if (name !== ".git") await rm(join(root, name), { recursive: true, force: true })
    await rm(dotGit)
    // Fails when something wrote a file meanwhile. The worktree then stays.
    await rmdir(root).catch(async (error) => {
      await writeFile(dotGit, gitFile)
      throw error
    })
  } catch (error) {
    throw new Error(`Comet could not delete all of ${root}. Git still knows the worktree, so you can remove it again. ${errorMessage(error)}`)
  }
  // The folder is gone, which is what the user asked for. A record that stays is one Git prunes by itself.
  await git(main, ["worktree", "remove", "--force", root]).catch(() => undefined)
}

/** A name from the first words of `text`, for a branch and a folder. A text with no letters gives a short random one. */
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

/**
 * A branch and a folder for a new worktree, called `name`, or `name-2`, `name-3` and on, until neither is
 * taken. It makes the empty folder, so two worktrees made at once never take one name, and what is in the
 * folder after is this worktree's own.
 */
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

/** Makes a folder. False when something is there already. */
function makeFolder(path: string): boolean {
  try {
    mkdirSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
}

/** Takes back a folder made for a worktree when Git put nothing in it. False when the folder holds something, which stays. */
function takeBack(path: string): boolean {
  try {
    rmdirSync(path)
    return true
  } catch {
    return !existsSync(path)
  }
}
