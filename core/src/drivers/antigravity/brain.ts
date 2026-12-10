import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs"
import { join } from "node:path"
import { brainFolder } from "./home"

/**
 * Reads the records agy keeps for itself in a session's `brain` folder, such as its inbox and transcript.
 * They are agy's private files, so Comet only reads them, bounded as T3 Code bounds them, and takes only a
 * plain file or folder, not a link. A caller reads anything it cannot read, or in a shape it does not know,
 * as no work to wait for.
 */

/** A session id that names one folder, as T3 Code checks it. */
const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/
/** The largest record read, and the most messages an inbox may hold before it proves nothing. */
const MAX_FILE_BYTES = 1024 * 1024
const MAX_MESSAGES = 256
/** How much of a transcript's end is read for its last step. */
const TAIL_BYTES = 256 * 1024
/** Bound the stat-keyed record cache so inactive sessions cannot accumulate without limit. */
const MAX_RECORD_CACHE = 512

interface CachedRecord {
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly value: object | undefined
}

const recordCache = new Map<string, CachedRecord>()
/** agy's file of the messages it has read, which is no message. */
export const READ_RECEIPTS = "read.json"

/** A message in a session's inbox, as agy writes it. */
export interface InboxMessage {
  readonly id?: unknown
  readonly sender: string
  readonly timestamp?: unknown
  readonly priority?: unknown
  readonly content?: unknown
  readonly sourceMetadata?: { readonly conversationId?: unknown } | null
}

/** The folder of agy's records for a session. Undefined for an id that is not agy's. */
export const recordsOf = (sessionId: string) => (SESSION_ID.test(sessionId) ? join(brainFolder(sessionId), ".system_generated") : undefined)

/** Whether an id may be a session's or a subagent's. */
export const isSessionId = (id: string) => SESSION_ID.test(id)

/** The names of the message files in a session's inbox. None when it has no inbox. Undefined when it holds more than Comet reads. */
export function inboxFiles(records: string): string[] | undefined {
  const folder = join(records, "messages")
  const stat = lstatSync(folder, { throwIfNoEntry: false })
  if (!stat) return []
  if (!stat.isDirectory()) return undefined
  const names = readdirSync(folder).filter((name) => name.endsWith(".json") && name !== READ_RECEIPTS)
  return names.length > MAX_MESSAGES ? undefined : names
}

/** Every message in a session's inbox. Undefined when one of them cannot be read or is in a shape it does not know. */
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

/** A JSON object in a plain file of a size Comet reads. Undefined when the file is missing, or holds anything else. */
export function record(path: string): object | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size > BigInt(MAX_FILE_BYTES)) {
    recordCache.delete(path)
    return undefined
  }
  const cached = recordCache.get(path)
  if (cached && cached.ino === stat.ino && cached.size === stat.size && cached.mtimeNs === stat.mtimeNs && cached.ctimeNs === stat.ctimeNs) {
    // Refresh insertion order for LRU eviction on repeated polls.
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

/** Whether a path is there at all, as anything. */
export const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined

/** The last line of a plain file, read from its end. Undefined when the line is longer than what is read. */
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
