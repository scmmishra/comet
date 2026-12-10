import { join } from "node:path"
import { inboxFiles, lastLine, parsed, present, READ_RECEIPTS, record, recordsOf } from "./brain"

const HIGH = "MESSAGE_PRIORITY_HIGH"
const LOW = "MESSAGE_PRIORITY_LOW"
const SYSTEM_MESSAGE = "SYSTEM_MESSAGE"

export function pendingReply(sessionId: string): boolean {
  const records = recordsOf(sessionId)
  if (!records) return false
  try {
    return unreadWake(records) || wakeTaken(join(records, "logs", "transcript.jsonl"))
  } catch {
    return false
  }
}

function unreadWake(records: string): boolean {
  const names = inboxFiles(records)
  if (!names?.length) return false
  const receiptsPath = join(records, "messages", READ_RECEIPTS)
  const receipts = present(receiptsPath) ? (record(receiptsPath) as Readonly<Record<string, unknown>> | undefined) : {}
  if (!receipts) return false
  return names.some((name) => {
    if (receipts[name.slice(0, -".json".length)] === true) return false
    const message = record(join(records, "messages", name)) as { id?: unknown; priority?: unknown } | undefined
    if (typeof message?.id === "string" && receipts[message.id] === true) return false
    return message?.priority === HIGH
  })
}

function wakeTaken(transcript: string): boolean {
  const step = parsed(lastLine(transcript)) as { type?: unknown; content?: unknown } | undefined
  if (step?.type !== SYSTEM_MESSAGE) return false
  return typeof step.content !== "string" || step.content.includes(`priority=${HIGH}`) || !step.content.includes(`priority=${LOW}`)
}
