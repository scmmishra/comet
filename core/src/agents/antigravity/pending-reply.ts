import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs"
import { join } from "node:path"
import { brainFolder } from "./home"

/** A session id that names one folder, as T3 Code checks it. */
const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/
/** The largest record read, and the most messages an inbox may hold before it proves nothing, as T3 Code bounds them. */
const MAX_FILE_BYTES = 1024 * 1024
const MAX_MESSAGES = 256
/** How much of the transcript's end is read for its last step. */
const TAIL_BYTES = 256 * 1024
/** agy's file of the messages it has read, by file name or by message id. */
const READ_RECEIPTS = "read.json"
/** A message that wakes the agent to reply, and one that does not. */
const HIGH = "MESSAGE_PRIORITY_HIGH"
const LOW = "MESSAGE_PRIORITY_LOW"
/** The transcript's step for a message agy took from its inbox. */
const SYSTEM_MESSAGE = "SYSTEM_MESSAGE"

/**
 * Whether agy has a reply queued that it has not started, after T3 Code's `readAntigravityPendingReply`. agy
 * keeps a wake, such as for a command that ended while it replied, in the session's inbox until it takes it.
 * A wake is queued while a high-priority message there is unread, or once agy took one as the transcript's last
 * step and has not replied. These are agy's private files, so this only reads them. Any file it cannot read,
 * or in a shape it does not know, means nothing is queued.
 */
export function pendingReply(sessionId: string): boolean {
  if (!SESSION_ID.test(sessionId)) return false
  const records = join(brainFolder(sessionId), ".system_generated")
  try {
    return unreadWake(join(records, "messages")) || wakeTaken(join(records, "logs", "transcript.jsonl"))
  } catch {
    return false
  }
}

/** Whether the inbox holds a high-priority message agy has not read. Read receipts it cannot read prove nothing. */
function unreadWake(inbox: string): boolean {
  if (!lstatSync(inbox, { throwIfNoEntry: false })?.isDirectory()) return false
  const names = readdirSync(inbox)
  const messages = names.filter((name) => name.endsWith(".json") && name !== READ_RECEIPTS)
  if (!messages.length || messages.length > MAX_MESSAGES) return false
  const receipts = names.includes(READ_RECEIPTS) ? readReceipts(join(inbox, READ_RECEIPTS)) : {}
  if (!receipts) return false
  return messages.some((name) => {
    if (receipts[name.slice(0, -".json".length)] === true) return false
    const message = record(join(inbox, name)) as { id?: unknown; priority?: unknown } | undefined
    if (typeof message?.id === "string" && receipts[message.id] === true) return false
    return message?.priority === HIGH
  })
}

function readReceipts(path: string): Readonly<Record<string, unknown>> | undefined {
  const receipts = record(path)
  return receipts && !Array.isArray(receipts) ? (receipts as Record<string, unknown>) : undefined
}

/** Whether the transcript's last step is a message agy took, with no reply after it, that is not marked low. */
function wakeTaken(transcript: string): boolean {
  const step = parsed(lastLine(transcript)) as { type?: unknown; content?: unknown } | undefined
  if (step?.type !== SYSTEM_MESSAGE) return false
  return typeof step.content !== "string" || step.content.includes(`priority=${HIGH}`) || !step.content.includes(`priority=${LOW}`)
}

/** A JSON object in a file of agy's own: a plain file, not a link, of a size it bounds. */
function record(path: string): object | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size > MAX_FILE_BYTES) return undefined
  const value = parsed(readFileSync(path, "utf8"))
  return value && typeof value === "object" ? value : undefined
}

/** The file's last line, read from its end. Undefined when the line is longer than what is read. */
function lastLine(path: string): string | undefined {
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

function parsed(json: string | undefined): unknown {
  if (json === undefined) return undefined
  try {
    return JSON.parse(json)
  } catch {
    return undefined
  }
}
