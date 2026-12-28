import type { FileView } from "@comet/protocol"
import { statSync } from "node:fs"
import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import { extname, isAbsolute, join, resolve, sep } from "node:path"
import { spawn } from "../../platform/environment"
import { projectFiles } from "./project-files"

const MAX_VIEW_BYTES = 1_000_000, IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico"])
const MAX_IMAGE_VIEW_BYTES = 12 * 1024 * 1024
const IMAGE_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp", ".ico": "image/x-icon", ".svg": "image/svg+xml",
}
const namedPath = (dir: string, path: string) => resolve(dir, path.startsWith("~/") ? join(homedir(), path.slice(2)) : path)
// Only a regular file is opened: the path comes from model output.
export function isFile(file: string): boolean {
  try { return statSync(file).isFile() } catch { return false }
}
// A client names a file by absolute path, by `~/` path, or relative to a project it has open.
export function clientPath(path: string, project?: string): string | undefined {
  if (!path || path.includes("\0")) return undefined
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : isAbsolute(path) ? resolve(path) : project ? resolve(project, path) : undefined
}
export const openableFile = (dir: string, path: string): string | undefined => { const file = namedPath(dir, path); return isFile(file) ? file : undefined }

export async function findNamedFile(dir: string, path: string, signal?: AbortSignal): Promise<string> {
  const literal = namedPath(dir, path)
  if (isFile(literal) || /^(\/|~\/|\.{1,2}\/)/.test(path) || path.endsWith("/")) return literal
  const folders = dir.split(sep).filter(Boolean), parts = path.split("/")
  for (let count = Math.min(folders.length, parts.length - 1); count > 0; count--) {
    if (!folders.slice(-count).every((f, i) => f === parts[i])) continue
    const candidate = join(dir, parts.slice(count).join("/"))
    if (isFile(candidate)) return candidate
    break
  }
  const matches = (await projectFiles(dir, { signal })).filter((f) => `/${f}`.endsWith(`/${path}`)).map((f) => join(dir, f)).filter(isFile)
  return matches.length === 1 ? matches[0]! : literal
}

export async function readForView(dir: string, path: string, previousStamp?: string): Promise<FileView> {
  const file = namedPath(dir, path), info = await stat(file).catch(() => undefined)
  if (!info?.isFile()) return { path: file, missing: true }
  // The stamp lets a client keep what it made of the file until the file changes.
  const ext = extname(file).toLowerCase(), image = IMAGE_EXTENSIONS.has(ext), stamp = `${info.ino}:${info.mtimeMs}:${info.size}`
  if (previousStamp === stamp) return { path: file, ...(image ? { image } : {}), stamp, unchanged: true }
  if (image) {
    if (info.size > MAX_IMAGE_VIEW_BYTES) return { path: file, image, stamp, truncated: true }
    const data = Buffer.from(await Bun.file(file).bytes()).toString("base64")
    return { path: file, image, stamp, mediaType: IMAGE_MIME[ext]!, data }
  }
  const bytes = await Bun.file(file).slice(0, MAX_VIEW_BYTES).bytes()
  if (bytes.subarray(0, 8000).includes(0)) return { path: file, stamp, binary: true }
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes, { stream: info.size > MAX_VIEW_BYTES })
  if (info.size <= MAX_VIEW_BYTES) return { path: file, stamp, text }
  const cut = text.lastIndexOf("\n")
  return { path: file, stamp, text: cut >= 0 ? text.slice(0, cut + 1) : text, truncated: true }
}

export async function readImageAsset(path: string, project?: string): Promise<{ readonly mediaType: string; readonly data: string } | undefined> {
  const resolved = clientPath(path, project)
  if (!resolved) return undefined
  const mediaType = IMAGE_MIME[extname(resolved).toLowerCase()]
  if (!mediaType) return undefined
  const info = await stat(resolved).catch(() => undefined)
  if (!info?.isFile() || info.size > MAX_IMAGE_VIEW_BYTES) return undefined
  return { mediaType, data: Buffer.from(await Bun.file(resolved).bytes()).toString("base64") }
}

export function openInEditor(file: string, line?: number) {
  try { spawn([process.env.COMET_EDITOR ?? "zed", line ? `${file}:${line}` : file], { stdout: "ignore", stderr: "ignore" }) } catch {
    // `open -t` always opens a text editor, so a script never runs from here.
    spawn(["open", "-t", file], { stdout: "ignore", stderr: "ignore" })
  }
}
