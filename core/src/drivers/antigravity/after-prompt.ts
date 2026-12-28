import { Silence } from "../../engine/silence"
import type { SessionUpdate, ToolCall } from "./protocol"

export interface BackgroundWork {
  outlivesPrompt(call: ToolCall): boolean; runsOn?(call: ToolCall): boolean; endsReply(update: SessionUpdate): boolean
  pendingReply?(sessionId: string): boolean; startsChildren?(call: ToolCall): boolean; childrenAtWork?(sessionId: string): boolean
}
export interface SilenceWatch { readonly limitMs: number; watchReply(sessionId: string): () => boolean }

export const SETTLE_MS = 3_000, REPLY_LIMIT_MS = 2 * 60_000, CHILD_POLL_MS = 5_000
// A call the agent never reports on would keep the tab busy for good.
export const HOLD_LIMIT_MS = 30 * 60_000

const OUTPUT: ReadonlySet<SessionUpdate["sessionUpdate"]> = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"])
export const isOutput = (update: SessionUpdate) => OUTPUT.has(update.sessionUpdate)
export const opensTurn = (update: SessionUpdate) => update.sessionUpdate !== "tool_call_update" && isOutput(update)
export const callOf = (u: SessionUpdate) => (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update" ? u : undefined)
export const hasEnded = ({ status }: Pick<ToolCall, "status">) => status === "completed" || status === "failed"

export class AfterPrompt {
  private readonly calls = new Set<string>(); private readonly launchers = new Set<string>(); private readonly ownCalls = new Set<string>()
  private replyOpen = true; private timer?: ReturnType<typeof setTimeout>
  constructor(private readonly work: BackgroundWork, private readonly call: (id: string) => ToolCall | undefined, private readonly sessionId: () => string | undefined) {}

  // agy starts a call with a `tool_call`. One it starts with no prompt open is part of a reply of its own, so the turn is not idle while it runs.
  // A progress update of any other call, from a prompt or an earlier turn, is not a reply. Its end is, since agy replies to it.
  take(update: SessionUpdate, prompting: boolean) {
    const id = callOf(update)?.toolCallId
    let progress = false
    if (id) {
      if (!prompting && update.sessionUpdate === "tool_call") this.ownCalls.add(id)
      this.calls.add(id)
      const c = this.call(id)
      if (c && this.work.startsChildren?.(c)) this.launchers.add(id); else this.launchers.delete(id)
      progress = !prompting && !this.ownCalls.has(id) && !!c && !hasEnded(c)
    }
    if (this.work.endsReply(update)) this.replyOpen = false; else if (isOutput(update) && !progress) this.replyOpen = true
  }
  // The mapper forgets a finished call when its turn ends, so the launchers of running subagents carry over by id.
  carry(to: AfterPrompt) { for (const id of this.calls) if (this.call(id)) to.calls.add(id); for (const id of this.launchers) to.launchers.add(id) }
  promptAnswered() { this.replyOpen = false; this.ownCalls.clear() }
  answered() { this.replyOpen = true }
  get replying() { return this.replyOpen }
  // agy marks the end of each model call, not only its reply's last, so a reply of its own is over only once its calls are.
  // A command it puts in the background in such a reply looks like any other, so it keeps the turn from being idle until a prompt is answered.
  get idle() { return !this.replyOpen && ![...this.ownCalls].some((id) => { const c = this.call(id); return !!c && !hasEnded(c) }) }
  clear() { clearTimeout(this.timer) }
  holds = () => this.callsRun() || this.childrenWork()
  pending = () => { const id = this.sessionId(); return id !== undefined && !!this.work.pendingReply?.(id) }
  private callsRun = () => [...this.calls].some((id) => { const c = this.call(id); return c?.status === "in_progress" && this.work.outlivesPrompt(c) })
  private childrenWork = () => { const id = this.sessionId(); return id !== undefined && this.launchers.size > 0 && !!this.work.childrenAtWork?.(id) }

  wait(stopping: boolean, end: () => void, quietMs = 0) {
    this.clear()
    const callsRunning = !stopping && this.callsRun()
    if (!stopping && !callsRunning && !this.replyOpen && this.childrenWork()) return this.pollChildren(stopping, end, quietMs)
    const settling = !stopping && !callsRunning && !this.replyOpen
    this.timer = setTimeout(() => {
      if (stopping || callsRunning) return end()
      if (this.replyOpen) { this.replyOpen = false; return this.childrenWork() ? this.pollChildren(stopping, end, REPLY_LIMIT_MS) : end() }
      if (!settling || !this.pending()) return end()
      this.replyOpen = true; this.wait(stopping, end)
    }, stopping ? SETTLE_MS : callsRunning ? HOLD_LIMIT_MS : this.replyOpen ? REPLY_LIMIT_MS : SETTLE_MS)
  }

  private pollChildren(stopping: boolean, end: () => void, quietMs: number) {
    if (quietMs >= HOLD_LIMIT_MS) return end()
    this.timer = setTimeout(() => this.wait(stopping, end, quietMs + CHILD_POLL_MS), CHILD_POLL_MS)
  }
}

export class PromptSilence {
  private readonly calls = new Set<string>(); private readonly silence: Silence
  constructor(limitMs: number, asking: () => boolean, over: () => void) { this.silence = new Silence(limitMs, () => asking() || this.calls.size > 0, over) }
  take(update: SessionUpdate) {
    const call = callOf(update)
    if (call && hasEnded(call)) this.calls.delete(call.toolCallId)
    else if (call && (call.status || call.sessionUpdate === "tool_call")) this.calls.add(call.toolCallId)
    this.silence.restart()
  }
  restart = () => this.silence.restart()
  clear = () => this.silence.clear()
}
