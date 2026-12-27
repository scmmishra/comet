import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

export const realPath = (dir: string): string => { try { return realpathSync(dir) } catch { return dir } }
export const samePath = (a: string, b: string) => a === b || realPath(a) === realPath(b)
export const isInside = (folder: string, dir: string) => { const rel = relative(realPath(resolve(folder)), realPath(resolve(dir))); return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) }
export function checkoutRoot(dir: string): string | undefined { for (let at = resolve(dir); ; at = dirname(at)) { if (existsSync(join(at, ".git"))) return at; if (dirname(at) === at) return undefined } }

export function linkedGitDir(root: string): { readonly isFile: boolean; readonly gitDir?: string } {
  const dotGit = join(root, ".git")
  if (!statSync(dotGit).isFile()) return { isFile: false }
  const target = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim()
  return { isFile: true, ...(target ? { gitDir: resolve(root, target) } : {}) }
}

export function mainCheckout(dir: string): string {
  const root = checkoutRoot(dir), gitDir = root ? linkedGitDir(root).gitDir : undefined, commonFile = gitDir ? join(gitDir, "commondir") : undefined
  if (!root || !gitDir || !commonFile || !existsSync(commonFile)) return dir
  const common = resolve(gitDir, readFileSync(commonFile, "utf8").trim())
  return basename(common) === ".git" ? join(dirname(common), relative(root, dir)) : dir
}
/** Whether two folders are one project: the same folder of one repo, in any of its checkouts. */
export const sameProject = (a: string, b: string) => samePath(mainCheckout(a), mainCheckout(b))
export function matchingFolder(project: string, checkout: string): string | undefined {
  const [from, to] = [checkoutRoot(project), checkoutRoot(checkout)]
  return from && to && sameProject(from, to) ? join(to, relative(from, project)) : undefined
}
