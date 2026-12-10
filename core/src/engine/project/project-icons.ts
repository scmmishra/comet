import { statSync } from "node:fs"
import { basename, extname } from "node:path"
import { projectFiles } from "./project-files"
import { insideProject } from "./project-path"

/** Image types a browser draws, by extension, with the type the core serves them as. */
const IMAGE_TYPES: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
}
/** File names that usually hold a project's mark. */
const ICON_NAME = /logo|icon|favicon|brand|mark|avatar/i
/** Enough to choose from without listing every icon in an icon set. */
const MAX_FILES = 60
/** An icon is small. A larger file is likely a screenshot or an asset, not a mark. */
const MAX_ICON_BYTES = 1024 * 1024

/**
 * Images in a project that look like its logo, for the icon picker. Favicons and logos near the root
 * come first. A file listed but deleted, or too large to be an icon, is left out.
 */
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
  // Stop stat-ing as soon as MAX_FILES valid serveable icons are found.
  for (const { path } of candidates) {
    if (iconFile(dir, path)) {
      found.push(path)
      if (found.length >= MAX_FILES) break
    }
  }
  return found
}

/** Lower comes first: favicons and logos before other marks, then shallower paths. */
function rank(path: string, base = basename(path)) {
  const name = base.toLowerCase()
  const kind = name.startsWith("favicon") ? 0 : name.includes("logo") ? 1 : 2
  return kind * 100 + path.split("/").length
}

/**
 * A project's icon file and its type, for the core to serve. It refuses a path outside the project,
 * a file that is not an image, and a file too large to be an icon.
 */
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
