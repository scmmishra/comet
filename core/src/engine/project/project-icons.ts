import { statSync } from "node:fs"
import { basename, extname } from "node:path"
import { projectFiles } from "./project-files"
import { insideProject } from "./project-path"

const IMAGE_TYPES: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
}
const ICON_NAME = /logo|icon|favicon|brand|mark|avatar/i
const MAX_FILES = 60
const MAX_ICON_BYTES = 1024 * 1024

export async function findIconFiles(dir: string): Promise<string[]> {
  const candidates: { readonly path: string; readonly rank: number }[] = []
  for (const path of await projectFiles(dir)) {
    if (!IMAGE_TYPES[extname(path).toLowerCase()]) continue
    const name = basename(path)
    if (!ICON_NAME.test(name)) continue
    candidates.push({ path, rank: rank(path, name) })
  }
  candidates.sort((a, b) => a.rank - b.rank || a.path.localeCompare(b.path))
  const found: string[] = []
  for (const { path } of candidates) {
    if (iconFile(dir, path)) {
      found.push(path)
      if (found.length >= MAX_FILES) break
    }
  }
  return found
}

function rank(path: string, base = basename(path)) {
  const name = base.toLowerCase()
  const kind = name.startsWith("favicon") ? 0 : name.includes("logo") ? 1 : 2
  return kind * 100 + path.split("/").length
}

export function iconFile(dir: string, path: string): { path: string; type: string } | undefined {
  const file = insideProject(dir, path)
  const type = IMAGE_TYPES[extname(path).toLowerCase()]
  if (!file || !type) return undefined
  try {
    const stat = statSync(file)
    return stat.isFile() && stat.size <= MAX_ICON_BYTES ? { path: file, type } : undefined
  } catch {
    return undefined
  }
}
