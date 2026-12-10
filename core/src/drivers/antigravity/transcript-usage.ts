import type { ContextTokenBreakdown } from "@comet/protocol"
import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import { join } from "node:path"
import { makeTokenBreakdown, nonNegative } from "../../engine/usage"
import { parsed, recordsOf } from "./brain"

export interface TranscriptUsageSnapshot {
  readonly model?: string
  readonly last?: ContextTokenBreakdown
  readonly total?: ContextTokenBreakdown
}

const PLANNER_RESPONSE = "PLANNER_RESPONSE"

export class TranscriptUsageReader {
  private ino?: bigint
  private offset = 0
  private model?: string
  private last?: ContextTokenBreakdown
  private total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
  private hasTotal = false

  constructor(private readonly transcriptPath: string) {}

  static forSession(sessionId: string): TranscriptUsageReader | undefined {
    const records = recordsOf(sessionId)
    return records ? new TranscriptUsageReader(join(records, "logs", "transcript.jsonl")) : undefined
  }

  read(): TranscriptUsageSnapshot | undefined {
    try {
      const stat = lstatSync(this.transcriptPath, { bigint: true, throwIfNoEntry: false })
      if (!stat?.isFile()) return undefined
      if (stat.ino !== this.ino || Number(stat.size) < this.offset) {
        this.ino = stat.ino
        this.offset = 0
        this.model = undefined
        this.last = undefined
        this.total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
        this.hasTotal = false
      }
      if (Number(stat.size) > this.offset) {
        const text = this.readNewLines()
        if (text) this.consume(text)
      }
      const total = this.hasTotal ? makeTokenBreakdown(this.total) : undefined
      if (!this.model && !this.last && !total) return undefined
      return {
        ...(this.model ? { model: this.model } : {}),
        ...(this.last ? { last: this.last } : {}),
        ...(total ? { total } : {}),
      }
    } catch {
      return undefined
    }
  }

  clearLast() {
    this.last = undefined
  }

  private readNewLines(): string {
    const fd = openSync(this.transcriptPath, "r")
    try {
      const fileSize = fstatSync(fd).size
      if (fileSize <= this.offset) return ""
      const len = fileSize - this.offset
      const buf = Buffer.alloc(len)
      let filled = 0
      while (filled < len) {
        const read = readSync(fd, buf, filled, len - filled, this.offset + filled)
        if (read === 0) break
        filled += read
      }
      const slice = buf.subarray(0, filled)
      // Slice on 0x0a so partial lines and multi-byte UTF-8 sequences never split across reads.
      const lastNewline = slice.lastIndexOf(0x0a)
      if (lastNewline < 0) return ""
      const complete = slice.subarray(0, lastNewline + 1)
      this.offset += complete.length
      return complete.toString("utf8")
    } finally {
      closeSync(fd)
    }
  }

  private consume(text: string) {
    for (const line of text.split("\n")) {
      if (!line.includes(PLANNER_RESPONSE)) continue
      const entry = parsed(line) as {
        type?: unknown
        model?: unknown
        input_tokens?: unknown
        cache_read_tokens?: unknown
        output_tokens?: unknown
      } | undefined
      if (!entry || entry.type !== PLANNER_RESPONSE) continue
      if (typeof entry.model === "string" && entry.model.trim()) this.model = entry.model.trim()
      // Antigravity's `transcript.jsonl` records `input_tokens` excluding `cache_read_tokens`.
      const fresh = nonNegative(entry.input_tokens)
      const cacheRead = nonNegative(entry.cache_read_tokens)
      const output = nonNegative(entry.output_tokens)
      const totalInput = fresh + cacheRead
      const last = makeTokenBreakdown({ inputTokens: totalInput, cachedInputTokens: cacheRead, outputTokens: output })
      if (!last) continue
      this.last = last
      this.total.inputTokens += totalInput
      this.total.cachedInputTokens += cacheRead
      this.total.outputTokens += output
      this.hasTotal = true
    }
  }
}
