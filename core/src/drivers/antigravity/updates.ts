import type { ThreadEvent, ThreadItem } from "@comet/protocol"
import { NULL_PRESENTER, type CometToolPresenter } from "../../engine/driver"
import { thought, thoughtLine, thoughtLineSettled, unfinishedResult } from "../../engine/steps"
import { clampPercent } from "../../engine/usage"
import type { SessionUpdate, ToolCall } from "./protocol"
import { toolItem, type ToolReader } from "./tools"

/**
 * Turns an ACP session's updates into thread events. Text and thoughts arrive in chunks, so it keeps the
 * message and the thought being written, and finishes them when a thought or a new tool call comes between,
 * or when the turn ends. An update of a call it knows, such as a command in the background, leaves them. It keeps each tool call, since an update carries only the fields that changed.
 */
export class UpdateMapper {
  private text?: { readonly id: string; text: string }
  private thinking?: { readonly id: string; text: string; label: string; settled: boolean }
  /** Set once the reply being written has ended, though its turn goes on. */
  private replyEnded = false
  private tools = new Map<string, ToolCall>()
  private compactions = new Map<string, { status: "running" | "done" | "failed" | "stopped"; readonly preTokens?: number }>()
  /** The last context token count reported by `usage_update`, used as `preTokens` when compaction starts. */
  private lastTokens?: number

  constructor(
    private readonly dir: string,
    private readonly reader: ToolReader,
    private readonly presenter: CometToolPresenter = NULL_PRESENTER,
  ) {}

  /** `at` stamps text that finishes. */
  map(update: SessionUpdate, at: number): ThreadEvent[] {
    const writes = update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk"
    return [...(writes && this.replyEnded ? this.finish(at) : []), ...this.mapUpdate(update, at)]
  }

  private mapUpdate(update: SessionUpdate, at: number): ThreadEvent[] {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        return update.content.type === "text" ? this.addText(update.content.text) : []
      case "agent_thought_chunk":
        return update.content.type === "text" ? [...this.endText(at), this.addThought(update.content.text)] : []
      case "tool_call":
      case "tool_call_update":
        return [...(this.tools.has(update.toolCallId) ? [] : this.finish(at)), item(this.updateTool(update))]
      case "compaction_update": {
        const status = compactionStatus(update.status)
        return [
          ...(this.compactions.has(update.compactionId) ? [] : this.finish(at)),
          item(this.updateCompaction(update.compactionId, status, update.error)),
          ...(status === "done" ? [{ kind: "context" as const, reading: null }] : []),
        ]
      }
      case "compaction_summary_chunk":
        // ACP v1 specifies that a summary chunk for an unseen id creates an in-progress compaction.
        return this.compactions.has(update.compactionId) ? [] : [...this.finish(at), item(this.updateCompaction(update.compactionId, "running"))]
      case "usage_update":
        if (update.size <= 0) return []
        this.lastTokens = update.used
        return [{ kind: "context", reading: { percent: clampPercent(Math.round((update.used / update.size) * 100)), tokens: update.used, maxTokens: update.size } }]
      default:
        return []
    }
  }

  /** Finishes the message and the thought being written, as the turn ends or something else comes between them. */
  finish(at: number): ThreadEvent[] {
    this.thinking = undefined
    this.replyEnded = false
    return this.endText(at)
  }

  /** The reply being written has ended. What is written next is a reply of its own, and until then this one can be taken back. */
  endReply() {
    this.replyEnded = true
  }

  /** A tool call as everything reported about it so far merges it. */
  call(toolCallId: string): ToolCall | undefined {
    return this.tools.get(toolCallId)
  }

  /** Takes back the text being written when `matches` says it is not the agent's reply. */
  dropText(matches: (text: string) => boolean): ThreadEvent[] {
    const text = this.text
    if (!text || !matches(text.text)) return []
    this.text = undefined
    return [{ kind: "items.remove", ids: [text.id] }]
  }

  /**
   * Ends each tool call still open as one that did not finish, after T3 Code: as stopped when the user
   * stopped the turn, else as failed. With `pendingOnly`, it ends only the calls the agent never started,
   * since an agent that is still alive may finish the rest.
   */
  endTools(end: "failed" | "stopped", pendingOnly = false): ThreadEvent[] {
    const open = [...this.tools.values()].filter((call) => (pendingOnly ? (call.status ?? "pending") === "pending" : call.status !== "completed" && call.status !== "failed"))
    return open.map((known) => {
      const call: ToolCall = { ...known, status: "failed" }
      this.tools.set(call.toolCallId, call)
      return item(toolItem(this.dir, call, this.reader, unfinishedResult(end), this.presenter))
    })
  }

  /** Ends each ACP compaction still running as failed or stopped when a turn ends without settling it. */
  endCompactions(end: "failed" | "stopped"): ThreadEvent[] {
    const out: ThreadEvent[] = []
    for (const [id, entry] of this.compactions) {
      if (entry.status !== "running") continue
      entry.status = end
      out.push(item({ type: "compaction", id: `compaction:${id}`, status: end, ...(entry.preTokens !== undefined ? { preTokens: entry.preTokens } : {}) }))
    }
    return out
  }

  /** Reads the latest reported context token count, clearing it when a compaction completes so stale pre-compaction counts are not reused. */
  takeLastTokens(clear = false): number | undefined {
    const tokens = this.lastTokens
    if (clear) this.lastTokens = undefined
    return tokens
  }

  private endText(at: number): ThreadEvent[] {
    const text = this.text
    this.text = undefined
    return text ? [item({ type: "text", id: text.id, text: text.text, done: true, at })] : []
  }

  private addText(chunk: string): ThreadEvent[] {
    this.thinking = undefined
    if (this.text) {
      this.text.text += chunk
      return [{ kind: "text.delta", id: this.text.id, delta: chunk }]
    }
    this.text = { id: crypto.randomUUID(), text: chunk }
    return [item({ type: "text", id: this.text.id, text: chunk, done: false })]
  }

  /** A thought starts as an item and streams deltas thereafter, updating its label when its summary line changes. */
  private addThought(chunk: string): ThreadEvent {
    if (!this.thinking) {
      const created = thought(crypto.randomUUID(), chunk)
      this.thinking = { id: created.id, text: chunk, label: created.label, settled: thoughtLineSettled(chunk) }
      return item(created)
    }
    this.thinking.text += chunk
    if (this.thinking.settled) {
      return { kind: "thought.delta", id: this.thinking.id, delta: chunk }
    }
    const nextLabel = thoughtLine(this.thinking.text)
    const labelChanged = nextLabel !== this.thinking.label
    this.thinking.label = nextLabel
    this.thinking.settled = thoughtLineSettled(this.thinking.text)
    return { kind: "thought.delta", id: this.thinking.id, delta: chunk, ...(labelChanged ? { label: nextLabel } : {}) }
  }

  private updateTool({ sessionUpdate: _, ...update }: Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>): ThreadItem {
    const known = this.tools.get(update.toolCallId)
    const changed = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== null && value !== undefined))
    const call: ToolCall = { ...known, ...changed, toolCallId: update.toolCallId }
    this.tools.set(call.toolCallId, call)
    return toolItem(this.dir, call, this.reader, undefined, this.presenter)
  }
  private updateCompaction(compactionId: string, status: "running" | "done" | "failed" | "stopped", error?: string | null): ThreadItem {
    const known = this.compactions.get(compactionId)
    const preTokens = known ? known.preTokens : this.lastTokens
    this.compactions.set(compactionId, { status, ...(preTokens !== undefined ? { preTokens } : {}) })
    if (status === "done") this.lastTokens = undefined
    const detail = status === "failed" && error ? error : undefined
    return { type: "compaction", id: `compaction:${compactionId}`, status, ...(preTokens !== undefined ? { preTokens } : {}), ...(detail ? { error: detail } : {}) }
  }
}

const compactionStatus = (status: string): "running" | "done" | "failed" | "stopped" =>
  status === "completed" ? "done" : status === "failed" ? "failed" : status === "cancelled" ? "stopped" : "running"

const item = (found: ThreadItem): ThreadEvent => ({ kind: "item", item: found })
