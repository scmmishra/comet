import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs"
import { join } from "node:path"
import { brainFolder } from "./home"

const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/
const MAX_FILE_BYTES = 1024 * 1024
const MAX_MESSAGES = 256
const TAIL_BYTES = 256 * 1024
const MAX_RECORD_CACHE = 512

interface CachedRecord {
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly value: object | undefined
}

const recordCache = new Map<string, CachedRecord>()
export const READ_RECEIPTS = "read.json"

export interface InboxMessage {
  readonly id?: unknown
  readonly sender: string
  readonly timestamp?: unknown
  readonly priority?: unknown
  readonly content?: unknown
  readonly sourceMetadata?: { readonly conversationId?: unknown } | null
}

export const recordsOf = (sessionId: string) => (SESSION_ID.test(sessionId) ? join(brainFolder(sessionId), ".system_generated") : undefined)

export const isSessionId = (id: string) => SESSION_ID.test(id)

export function inboxFiles(records: string): string[] | undefined {
  const folder = join(records, "messages")
  const stat = lstatSync(folder, { throwIfNoEntry: false })
  if (!stat) return []
  if (!stat.isDirectory()) return undefined
  const names = readdirSync(folder).filter((name) => name.endsWith(".json") && name !== READ_RECEIPTS)
  return names.length > MAX_MESSAGES ? undefined : names
}

export function inbox(records: string): InboxMessage[] | undefined {
  const names = inboxFiles(records)
  if (!names) return undefined
  const messages: InboxMessage[] = []
  for (const name of names) {
    const message = record(join(records, "messages", name)) as Partial<InboxMessage> | undefined
    if (typeof message?.sender !== "string") return undefined
    messages.push(message as InboxMessage)
  }
  return messages
}

export function record(path: string): object | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size > BigInt(MAX_FILE_BYTES)) {
    recordCache.delete(path)
    return undefined
  }
  const cached = recordCache.get(path)
  if (cached && cached.ino === stat.ino && cached.size === stat.size && cached.mtimeNs === stat.mtimeNs && cached.ctimeNs === stat.ctimeNs) {
    recordCache.delete(path)
    recordCache.set(path, cached)
    return cached.value
  }
  const value = parsed(readFileSync(path, "utf8"))
  const objectValue = value && typeof value === "object" && !Array.isArray(value) ? value : undefined
  recordCache.delete(path)
  if (recordCache.size >= MAX_RECORD_CACHE) {
    const oldest = recordCache.keys().next().value
    if (oldest !== undefined) recordCache.delete(oldest)
  }
  recordCache.set(path, { ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, value: objectValue })
  return objectValue
}

export const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined

export function lastLine(path: string): string | undefined {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined
  const file = openSync(path, "r")
  try {
    const size = fstatSync(file).size
    const start = Math.max(0, size - TAIL_BYTES)
    const tail = Buffer.alloc(size - start)
    const read = readSync(file, tail, 0, tail.length, start)
    const lines = tail.toString("utf8", 0, read).trimEnd().split("\n")
    return lines.length > 1 || start === 0 ? lines.at(-1) : undefined
  } finally {
    closeSync(file)
  }
}

export function parsed(json: string | undefined): unknown {
  if (json === undefined) return undefined
  try {
    return JSON.parse(json)
  } catch {
    return undefined
  }
}
