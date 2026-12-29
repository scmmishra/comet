import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { mkdir, open, rename, rm, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"

export const cometHome = () => process.env.COMET_HOME ?? join(homedir(), ".comet")
export const instanceHome = () => (process.env.COMET_INSTANCE ? join(cometHome(), process.env.COMET_INSTANCE) : cometHome())
export const instanceName = () => process.env.COMET_INSTANCE ?? "main"

export function projectDataPath(kind: string, dir: string): string {
  const hash = Bun.CryptoHasher.hash("sha256", dir, "hex").slice(0, 8)
  return join(cometHome(), kind, `${basename(dir)}-${hash}.json`)
}

const tempPath = (path: string) => `${path}.${process.pid}.${crypto.randomUUID()}.tmp`

/** `mode` is set as the file is made, so a file with a secret is never readable by others, not even for a moment. */
export function writeFileAtomic(path: string, data: string | Uint8Array, mode?: number) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = tempPath(path)
  try {
    writeFileSync(temporary, data, mode === undefined ? {} : { mode })
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

export const writeJsonFile = (path: string, value: unknown) => writeFileAtomic(path, JSON.stringify(value, null, 2))

export async function writeJsonFileAsync(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = tempPath(path)
  try {
    await Bun.write(temporary, JSON.stringify(value, null, 2))
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

export function parseJson<T = unknown>(raw: string | null | undefined): T | undefined {
  if (!raw) return undefined
  try {
    return JSON.parse(raw) as T
  } catch {
    return undefined
  }
}

export function readJsonFile<T = unknown>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T
  } catch {
    return undefined
  }
}

export interface JsonlCursor {
  offset: number
  ino?: number
}

export function readNewJsonlLines(path: string, cursor: JsonlCursor): string[] {
  const info = statSync(path, { throwIfNoEntry: false })
  if (!info?.isFile()) return []
  if ((cursor.ino !== undefined && cursor.ino !== info.ino) || info.size < cursor.offset) cursor.offset = 0
  cursor.ino = info.ino
  const unread = info.size - cursor.offset
  if (unread <= 0) return []
  const buf = Buffer.allocUnsafe(unread)
  let read = 0
  let fd: number | undefined
  try {
    fd = openSync(path, "r")
    read = readSync(fd, buf, 0, unread, cursor.offset)
  } catch {
    return []
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  const end = buf.lastIndexOf(0x0a, read - 1)
  if (end < 0) return []
  cursor.offset += end + 1
  return buf.subarray(0, end).toString("utf8").split("\n")
}

export interface AsyncJsonlOptions {
  readonly onLine?: (line: string) => void
  readonly onReset?: () => void
}

const JSONL_CHUNK_BYTES = 64 * 1024

export async function readNewJsonlLinesAsync(path: string, cursor: JsonlCursor, options?: AsyncJsonlOptions): Promise<string[]> {
  const info = await stat(path).catch(() => undefined)
  if (!info?.isFile()) return []
  if ((cursor.ino !== undefined && cursor.ino !== info.ino) || info.size < cursor.offset) {
    cursor.offset = 0
    options?.onReset?.()
  }
  cursor.ino = info.ino
  if (info.size <= cursor.offset) return []
  const onLine = options?.onLine
  const lines: string[] = []
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(path, "r")
    const buf = Buffer.allocUnsafe(JSONL_CHUNK_BYTES)
    let parts: Buffer<ArrayBufferLike>[] = [], pos = cursor.offset
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, pos)
      if (!bytesRead) break
      pos += bytesRead
      const slice = buf.subarray(0, bytesRead)
      const lastNl = slice.lastIndexOf(0x0a)
      if (lastNl === -1) {
        parts.push(Buffer.from(slice))
        continue
      }
      const complete = parts.length ? Buffer.concat([...parts, slice.subarray(0, lastNl + 1)]) : slice.subarray(0, lastNl + 1)
      cursor.offset += complete.length
      const tail = slice.subarray(lastNl + 1)
      parts = tail.length ? [Buffer.from(tail)] : []
      for (const line of complete.subarray(0, complete.length - 1).toString("utf8").split("\n")) {
        if (onLine) onLine(line)
        else lines.push(line)
      }
    }
  } catch {
    return onLine ? [] : lines
  } finally {
    if (handle) await handle.close().catch(() => undefined)
  }
  return lines
}

export function fileStamp(path: string): string {
  const info = statSync(path, { throwIfNoEntry: false })
  return info ? `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}` : "missing"
}

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  return value
}
