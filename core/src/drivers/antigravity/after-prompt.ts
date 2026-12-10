import type { SessionUpdate, ToolCall } from "./protocol"

export interface BackgroundWork {
  outlivesPrompt(call: ToolCall): boolean
  endsReply(update: SessionUpdate): boolean
  pendingReply?(sessionId: string): boolean
  startsChildren?(call: ToolCall): boolean
  childrenAtWork?(sessionId: string): boolean
}

export const SETTLE_MS = 3_000
export const REPLY_LIMIT_MS = 2 * 60_000
// A call the agent never reports on would keep the tab busy for good.
export const HOLD_LIMIT_MS = 30 * 60_000

export const CHILD_POLL_MS = 5_000

const OUTPUT: ReadonlySet<SessionUpdate["sessionUpdate"]> = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"])

export const isOutput = (update: SessionUpdate) => OUTPUT.has(update.sessionUpdate)

export const opensTurn = (update: SessionUpdate) => update.sessionUpdate !== "tool_call_update" && isOutput(update)

export class AfterPrompt {
  private readonly calls = new Set<string>()
  private replyOpen = true
  private timer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly work: BackgroundWork,
    private readonly call: (toolCallId: string) => ToolCall | undefined,
    private readonly sessionId: () => string | undefined,
  ) {}

  take(update: SessionUpdate) {
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") this.calls.add(update.toolCallId)
    if (this.work.endsReply(update)) this.replyOpen = false
    else if (isOutput(update)) this.replyOpen = true
  }

  promptAnswered() {
    this.replyOpen = false
  }

  answered() {
    this.replyOpen = true
  }

  get replying() {
    return this.replyOpen
  }

  holds(): boolean {
    return this.callsRun() || this.childrenWork()
  }

  private callsRun(): boolean {
    return [...this.calls].some((id) => {
      const call = this.call(id)
      return call?.status === "in_progress" && this.work.outlivesPrompt(call)
    })
  }

  private childrenWork(): boolean {
    const id = this.sessionId()
    const started = [...this.calls].some((callId) => {
      const call = this.call(callId)
      return !!call && !!this.work.startsChildren?.(call)
    })
    return started && id !== undefined && !!this.work.childrenAtWork?.(id)
  }

  pending(): boolean {
    const id = this.sessionId()
    return id !== undefined && !!this.work.pendingReply?.(id)
  }

  wait(stopping: boolean, end: () => void, quietMs = 0) {
    this.clear()
    const callsRunning = !stopping && this.callsRun()
    if (!stopping && !callsRunning && !this.replyOpen && this.childrenWork()) {
      return this.pollChildren(stopping, end, quietMs)
    }
    const settling = !stopping && !callsRunning && !this.replyOpen
    const quiet = stopping ? SETTLE_MS : callsRunning ? HOLD_LIMIT_MS : this.replyOpen ? REPLY_LIMIT_MS : SETTLE_MS
    this.timer = setTimeout(() => {
      if (stopping || callsRunning) return end()
      if (this.replyOpen) {
        this.replyOpen = false
        return this.childrenWork() ? this.pollChildren(stopping, end, REPLY_LIMIT_MS) : end()
      }
      if (!settling || !this.pending()) return end()
      this.replyOpen = true
      this.wait(stopping, end)
    }, quiet)
  }

  private pollChildren(stopping: boolean, end: () => void, quietMs: number) {
    if (quietMs >= HOLD_LIMIT_MS) return end()
    this.timer = setTimeout(() => this.wait(stopping, end, quietMs + CHILD_POLL_MS), CHILD_POLL_MS)
  }

  clear() {
    clearTimeout(this.timer)
  }
}
