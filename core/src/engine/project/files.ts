import type { FileView } from "@comet/protocol"
import { statSync } from "node:fs"
import { open, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { extname, join, resolve, sep } from "node:path"
import { spawn } from "../../platform/environment"
import { projectFiles } from "./project-files"

const MAX_VIEW_BYTES = 1_000_000
const SNIFF_BYTES = 8000
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico"])

const editor = () => process.env.COMET_EDITOR ?? "zed"

function namedPath(dir: string, path: string): string {
  return resolve(dir, path.startsWith("~/") ? join(homedir(), path.slice(2)) : path)
}

// Only a regular file is opened: the path comes from model output.
function isFile(file: string): boolean {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

export function openableFile(dir: string, path: string): string | undefined {
  const file = namedPath(dir, path)
  return isFile(file) ? file : undefined
}

export async function findNamedFile(dir: string, path: string, signal?: AbortSignal): Promise<string> {
  const literal = namedPath(dir, path)
  if (isFile(literal) || !isPlainRelative(path)) return literal
  const repeated = withoutProjectFolders(dir, path)
  if (repeated && isFile(join(dir, repeated))) return join(dir, repeated)
  const tail = `/${path}`
  const matches = (await projectFiles(dir, signal)).filter((file) => `/${file}`.endsWith(tail)).map((file) => join(dir, file)).filter(isFile)
  return matches.length === 1 ? matches[0]! : literal
}

function isPlainRelative(path: string): boolean {
  return !/^(\/|~\/|\.{1,2}\/)/.test(path) && !path.endsWith("/")
}

function withoutProjectFolders(dir: string, path: string): string | undefined {
  const folders = dir.split(sep).filter(Boolean)
  const parts = path.split("/")
  for (let count = Math.min(folders.length, parts.length - 1); count > 0; count--) {
    if (folders.slice(-count).every((folder, i) => folder === parts[i])) return parts.slice(count).join("/")
  }
  return undefined
}

export async function readForView(dir: string, path: string): Promise<FileView> {
  const file = namedPath(dir, path)
  const info = await stat(file).catch(() => undefined)
  if (!info?.isFile()) return { path: file, missing: true }
  if (IMAGE_EXTENSIONS.has(extname(file).toLowerCase())) return { path: file, image: true }
  const size = info.size
  const bytes = Buffer.alloc(Math.min(size, MAX_VIEW_BYTES))
  const handle = await open(file, "r")
  try {
    await handle.read(bytes, 0, bytes.length, 0)
  } finally {
    await handle.close()
  }
  return formatFileView(file, size, bytes)
}

function formatFileView(file: string, size: number, bytes: Buffer): FileView {
  if (bytes.subarray(0, SNIFF_BYTES).includes(0)) return { path: file, binary: true }
  const text = bytes.toString("utf8")
  if (size <= MAX_VIEW_BYTES) return { path: file, text }
  const lines = text.slice(0, text.lastIndexOf("\n") + 1)
  return { path: file, text: lines || new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes, { stream: true }), truncated: true }
}

export function openInEditor(file: string, line?: number) {
  const target = line ? `${file}:${line}` : file
  try {
    spawn([editor(), target], { stdout: "ignore", stderr: "ignore" })
  } catch {
    // `open -t` always opens a text editor, so a script never runs from here.
    spawn(["open", "-t", file], { stdout: "ignore", stderr: "ignore" })
  }
}
