import { statSync } from "node:fs"
import { basename, extname } from "node:path"
import { projectFiles } from "./project-files"
import { insideProject } from "./project-path"

const IMAGE_TYPES: Record<string, string> = { ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" }
const ICON_NAME = /logo|icon|favicon|brand|mark|avatar/i

export async function findIconFiles(dir: string): Promise<string[]> {
  return (await projectFiles(dir))
    .filter((p) => IMAGE_TYPES[extname(p).toLowerCase()] && ICON_NAME.test(basename(p)))
    .map((path) => { const n = basename(path).toLowerCase(); return { path, rank: (n.startsWith("favicon") ? 0 : n.includes("logo") ? 1 : 2) * 100 + path.split("/").length } })
    .sort((a, b) => a.rank - b.rank || a.path.localeCompare(b.path))
    .map((c) => c.path)
    .filter((p) => iconFile(dir, p))
    .slice(0, 60)
}

export function iconFile(dir: string, path: string): { path: string; type: string } | undefined {
  const file = insideProject(dir, path), type = IMAGE_TYPES[extname(path).toLowerCase()]
  const stat = file && type ? statSync(file, { throwIfNoEntry: false }) : undefined
  return stat?.isFile() && stat.size <= 1024 * 1024 ? { path: file!, type: type! } : undefined
}

export async function readIconAsset(dir: string, path: string): Promise<{ readonly mediaType: string; readonly data: string } | undefined> {
  const icon = iconFile(dir, path)
  return icon ? { mediaType: icon.type, data: Buffer.from(await Bun.file(icon.path).bytes()).toString("base64") } : undefined
}
