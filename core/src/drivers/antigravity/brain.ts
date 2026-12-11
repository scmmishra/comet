import type { ContextTokenBreakdown } from "@comet/protocol"
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs"
import { open, stat } from "node:fs/promises"
import { join } from "node:path"
import { makeTokenBreakdown, nonNegative } from "../../engine/usage"
import { parseJson } from "../../platform/data-files"
import { isRecord, trimString } from "../../platform/text"
import { brainFolder } from "./home"

const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/, HIGH = "MESSAGE_PRIORITY_HIGH", PLANNER_RESPONSE = "PLANNER_RESPONSE", USAGE_CHUNK_BYTES = 64 * 1024
const recordCache = new Map<string, { readonly stamp: string; readonly value: object | undefined }>()

export const READ_RECEIPTS = "read.json"
export const isSessionId = (id: string) => SESSION_ID.test(id)
export const recordsOf = (sessionId: string) => (SESSION_ID.test(sessionId) ? join(brainFolder(sessionId), ".system_generated") : undefined)
export const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined
export interface InboxMessage { readonly id?: unknown; readonly sender: string; readonly timestamp?: unknown; readonly priority?: unknown; readonly content?: unknown; readonly sourceMetadata?: { readonly conversationId?: unknown } | null }
export interface TranscriptUsageSnapshot { readonly model?: string; readonly last?: ContextTokenBreakdown; readonly total?: ContextTokenBreakdown }

export function inboxFiles(records: string): string[] | undefined {
  const dir = join(records, "messages"), stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!stat) return []
  if (!stat.isDirectory()) return undefined
  const names = readdirSync(dir).filter((name) => name.endsWith(".json") && name !== READ_RECEIPTS)
  return names
}
export function inbox(records: string): InboxMessage[] | undefined {
  const names = inboxFiles(records)
  if (!names) return undefined
  const messages: InboxMessage[] = []
  for (const name of names) {
    const m = record(join(records, "messages", name)) as Partial<InboxMessage> | undefined
    if (typeof m?.sender !== "string") return undefined
    messages.push(m as InboxMessage)
  }
  return messages
}
export function record(path: string): object | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size > 1_048_576n) { recordCache.delete(path); return undefined }
  const stamp = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`, cached = recordCache.get(path)
  if (cached?.stamp === stamp) { recordCache.delete(path); recordCache.set(path, cached); return cached.value }
  const raw = parseJson(readFileSync(path, "utf8")), value = isRecord(raw) ? raw : undefined
  recordCache.delete(path)
  if (recordCache.size >= 4096) recordCache.delete(recordCache.keys().next().value!)
  recordCache.set(path, { stamp, value })
  return value
}
export function lastLine(path: string): string | undefined {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined
  const fd = openSync(path, "r")
  try {
    const size = fstatSync(fd).size, start = Math.max(0, size - 256 * 1024), tail = Buffer.alloc(size - start)
    const lines = tail.toString("utf8", 0, readSync(fd, tail, 0, tail.length, start)).trimEnd().split("\n")
    return lines.length > 1 || start === 0 ? lines.at(-1) : undefined
  } finally { closeSync(fd) }
}
export function pendingReply(sessionId: string): boolean {
  const records = recordsOf(sessionId)
  if (!records) return false
  try {
    const names = inboxFiles(records), receiptsPath = join(records, "messages", READ_RECEIPTS)
    const receipts = names?.length ? (present(receiptsPath) ? (record(receiptsPath) as Readonly<Record<string, unknown>> | undefined) : {}) : undefined
    const unread = !!receipts && names!.some((name) => {
      if (receipts[name.slice(0, -5)] === true) return false
      const m = record(join(records, "messages", name)) as { id?: unknown; priority?: unknown } | undefined
      return !(typeof m?.id === "string" && receipts[m.id] === true) && m?.priority === HIGH
    })
    if (unread) return true
    const step = parseJson<{ type?: unknown; content?: unknown }>(lastLine(join(records, "logs", "transcript.jsonl")))
    return step?.type === "SYSTEM_MESSAGE" && (typeof step.content !== "string" || step.content.includes(`priority=${HIGH}`) || !step.content.includes("priority=MESSAGE_PRIORITY_LOW"))
  } catch { return false }
}

export class TranscriptUsageReader {
  private offset = 0; private ino?: number; private clearGen = 0; private pending: Promise<void> = Promise.resolve()
  private model?: string; private last?: ContextTokenBreakdown; private hasTotal = false
  private total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
  constructor(private readonly transcriptPath: string) {}
  static forSession(sessionId: string) { const r = recordsOf(sessionId); return r ? new TranscriptUsageReader(join(r, "logs", "transcript.jsonl")) : undefined }
  clearLast() { this.last = undefined; this.clearGen++ }

  read(): Promise<TranscriptUsageSnapshot | undefined> {
    const startGen = this.clearGen
    const next = this.pending.then(() => this.readOnce(startGen))
    this.pending = next.then(() => undefined, () => undefined)
    return next
  }

  private async readOnce(startGen: number): Promise<TranscriptUsageSnapshot | undefined> {
    const info = await stat(this.transcriptPath).catch(() => undefined)
    if (!info?.isFile()) return undefined
    if ((this.ino !== undefined && this.ino !== info.ino) || info.size < this.offset) {
      this.offset = 0; this.ino = info.ino; this.model = this.last = undefined; this.hasTotal = false
      this.total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
    } else this.ino ??= info.ino
    if (info.size > this.offset) {
      const handle = await open(this.transcriptPath, "r")
      try {
        const buf = Buffer.allocUnsafe(USAGE_CHUNK_BYTES)
        let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0), pos = this.offset
        while (true) {
          const { bytesRead } = await handle.read(buf, 0, buf.length, pos)
          if (!bytesRead) break
          pos += bytesRead
          const combined = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead)
          const lastNl = combined.lastIndexOf(0x0a)
          if (lastNl === -1) { carry = Buffer.from(combined); continue }
          const complete = combined.subarray(0, lastNl + 1)
          this.offset += complete.length
          carry = Buffer.from(combined.subarray(lastNl + 1))
          for (const line of complete.toString("utf8").split("\n")) {
            if (!line || !line.includes(PLANNER_RESPONSE)) continue
            const e = parseJson<{ type?: unknown; model?: unknown; input_tokens?: unknown; cache_read_tokens?: unknown; output_tokens?: unknown }>(line)
            if (e?.type !== PLANNER_RESPONSE) continue
            this.model = trimString(e.model) ?? this.model
            // Antigravity's `transcript.jsonl` records `input_tokens` excluding `cache_read_tokens`.
            const cached = nonNegative(e.cache_read_tokens), input = nonNegative(e.input_tokens) + cached, output = nonNegative(e.output_tokens)
            const last = makeTokenBreakdown({ inputTokens: input, cachedInputTokens: cached, outputTokens: output })
            if (!last) continue
            this.last = last; this.hasTotal = true; this.total.inputTokens += input; this.total.cachedInputTokens += cached; this.total.outputTokens += output
          }
        }
      } finally {
        await handle.close()
      }
    }
    if (this.clearGen !== startGen) this.last = undefined
    const total = this.hasTotal ? makeTokenBreakdown(this.total) : undefined
    return this.model || this.last || total ? { ...(this.model ? { model: this.model } : {}), ...(this.last ? { last: this.last } : {}), ...(total ? { total } : {}) } : undefined
  }
}
