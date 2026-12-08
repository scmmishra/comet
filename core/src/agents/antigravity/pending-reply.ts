import { join } from "node:path"
import { inboxFiles, lastLine, parsed, present, READ_RECEIPTS, record, recordsOf } from "./brain"

/** A message that wakes the agent to reply, and one that does not. */
const HIGH = "MESSAGE_PRIORITY_HIGH"
const LOW = "MESSAGE_PRIORITY_LOW"
/** The transcript's step for a message agy took from its inbox. */
const SYSTEM_MESSAGE = "SYSTEM_MESSAGE"

/**
 * Whether agy has a reply queued that it has not started, after T3 Code's `readAntigravityPendingReply`. agy
 * keeps a wake, such as for a command that ended while it replied, in the session's inbox until it takes it.
 * A wake is queued while a high-priority message there is unread, or once agy took one as the transcript's last
 * step and has not replied. Anything it cannot read, or in a shape it does not know, means nothing is queued.
 */
export function pendingReply(sessionId: string): boolean {
  const records = recordsOf(sessionId)
  if (!records) return false
  try {
    return unreadWake(records) || wakeTaken(join(records, "logs", "transcript.jsonl"))
  } catch {
    return false
  }
}

/** Whether the inbox holds a high-priority message agy has not read. Read receipts it cannot read prove nothing. */
function unreadWake(records: string): boolean {
  const names = inboxFiles(records)
  if (!names?.length) return false
  const receiptsPath = join(records, "messages", READ_RECEIPTS)
  const receipts = present(receiptsPath) ? (record(receiptsPath) as Readonly<Record<string, unknown>> | undefined) : {}
  if (!receipts) return false
  return names.some((name) => {
    // agy marks a message read by its file's name or by its id.
    if (receipts[name.slice(0, -".json".length)] === true) return false
    const message = record(join(records, "messages", name)) as { id?: unknown; priority?: unknown } | undefined
    if (typeof message?.id === "string" && receipts[message.id] === true) return false
    return message?.priority === HIGH
  })
}

/** Whether the transcript's last step is a message agy took, with no reply after it, that is not marked low. */
function wakeTaken(transcript: string): boolean {
  const step = parsed(lastLine(transcript)) as { type?: unknown; content?: unknown } | undefined
  if (step?.type !== SYSTEM_MESSAGE) return false
  return typeof step.content !== "string" || step.content.includes(`priority=${HIGH}`) || !step.content.includes(`priority=${LOW}`)
}
