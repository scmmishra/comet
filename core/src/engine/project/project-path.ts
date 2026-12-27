import { statSync } from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { isBeingRemoved } from "../git/worktrees"

export function isProjectFolder(dir: string): boolean {
  try { return isAbsolute(dir) && statSync(dir).isDirectory() && !isBeingRemoved(dir) } catch { return false }
}
export const cannotOpen = (dir: string) => new Error(`Comet cannot open ${dir}: ${isBeingRemoved(dir) ? "its worktree is being removed" : "it is not a folder"}.`)
export function requireProjectFolder(dir: string) { if (!isProjectFolder(dir)) throw cannotOpen(dir) }

export function insideProject(dir: string, path: string): string | undefined {
  const absolute = resolve(dir, path)
  const inside = relative(dir, absolute)
  return inside && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside) ? absolute : undefined
}
