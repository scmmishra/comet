import { statSync } from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"

export function isProjectFolder(dir: string) {
  if (!isAbsolute(dir)) return false
  try {
    return statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true
  } catch {
    return false
  }
}

export const notAFolder = (dir: string) => new Error(`Comet cannot open ${dir}: it is not a folder.`)

export function requireProjectFolder(dir: string) {
  if (!isProjectFolder(dir)) throw notAFolder(dir)
}

export function insideProject(dir: string, path: string): string | undefined {
  const absolute = resolve(dir, path)
  const inside = relative(dir, absolute)
  return inside && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside) ? absolute : undefined
}
