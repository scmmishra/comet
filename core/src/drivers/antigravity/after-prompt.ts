import type { SessionUpdate, ToolCall } from "./protocol"

/** What an agent that works past its prompt says about that work. */
export interface BackgroundWork {
  /** Whether a running call goes on after the prompt answers, so that the turn waits for it to end. */
  outlivesPrompt(call: ToolCall): boolean
  /** Whether an update ends a reply. A reply the agent starts by itself has no prompt to answer, so this ends it. */
  endsReply(update: SessionUpdate): boolean
  /** Whether the agent has a reply queued that it has not started. It may not throw, and says no when it cannot tell. */
  pendingReply?(sessionId: string): boolean
  /** Whether a call starts subagents of the agent's own, which work on after the call ends. */
  startsChildren?(call: ToolCall): boolean
  /** Whether a session has subagents of its own still working. It may not throw, and says no when it cannot tell. */
  childrenAtWork?(sessionId: string): boolean
}

/**
 * How long the agent stays quiet after a reply ends before its turn ends, as T3 Code waits. An agent may
 * mark the end of every model call, not only the last, and its next call may follow within milliseconds.
 */
export const SETTLE_MS = 3_000
/** How long an open reply may stay quiet before its turn ends anyway. A model can be silent for seconds before its first token. As T3 Code. */
export const REPLY_LIMIT_MS = 2 * 60_000
/**
 * How long a call the turn waits on, or a subagent it started, may stay quiet before the turn ends anyway, as
 * T3 Code. A call the agent never reports on would keep the tab busy for good. If the call ends later, its
 * reply starts a turn.
 */
export const HOLD_LIMIT_MS = 30 * 60_000

/** How often a turn reads whether the subagents it started still work, since the agent says nothing when one ends. */
export const CHILD_POLL_MS = 5_000

/** The updates that carry what the agent wrote or did. */
const OUTPUT: ReadonlySet<SessionUpdate["sessionUpdate"]> = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"])

/** Whether an update carries what the agent wrote or did. */
export const isOutput = (update: SessionUpdate) => OUTPUT.has(update.sessionUpdate)

/**
 * Whether an update starts a turn when none is open. A lone update of a call does not: a call that a stop
 * ended reports its end after its turn. When the agent goes on after a call, its reply starts the turn.
 */
export const opensTurn = (update: SessionUpdate) => update.sessionUpdate !== "tool_call_update" && isOutput(update)

/**
 * What keeps one turn open after its prompt answered, for an agent that works past its prompt. It follows
 * the calls the turn runs and whether a reply is open. The turn ends once the agent has been quiet long
 * enough: briefly after a reply ends, longer while a reply is open, and longest while a call it waits on runs
 * or a subagent it started works.
 */
export class AfterPrompt {
  /** The calls the turn ran, by id. Only these hold it, so a call an earlier turn gave up on does not. */
  private readonly calls = new Set<string>()
  /** A turn opens on a model call: its prompt's, or the one whose output started it. */
  private replyOpen = true
  private timer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly work: BackgroundWork,
    /** A call as the session knows it now. */
    private readonly call: (toolCallId: string) => ToolCall | undefined,
    /** The session's id, once it has one. */
    private readonly sessionId: () => string | undefined,
  ) {}

  /** Follows an update of the turn. */
  take(update: SessionUpdate) {
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") this.calls.add(update.toolCallId)
    if (this.work.endsReply(update)) this.replyOpen = false
    else if (isOutput(update)) this.replyOpen = true
  }

  /** The prompt answered, which ended its reply. */
  promptAnswered() {
    this.replyOpen = false
  }

  /** The user answered a request, and the agent goes on with its reply. */
  answered() {
    this.replyOpen = true
  }

  /** Whether a reply is under way: the agent has written or acted since the last reply ended. */
  get replying() {
    return this.replyOpen
  }

  /** Whether the turn waits on work past its prompt: a call it ran that still runs, or subagents it started that still work. */
  holds(): boolean {
    return this.callsRun() || this.childrenWork()
  }

  /** Whether a call the turn ran still runs past its prompt. A call that waits for permission has not started. */
  private callsRun(): boolean {
    return [...this.calls].some((id) => {
      const call = this.call(id)
      return call?.status === "in_progress" && this.work.outlivesPrompt(call)
    })
  }

  /** Whether the turn started subagents, and one of them still works. */
  private childrenWork(): boolean {
    const id = this.sessionId()
    const started = [...this.calls].some((callId) => {
      const call = this.call(callId)
      return !!call && !!this.work.startsChildren?.(call)
    })
    return started && id !== undefined && !!this.work.childrenAtWork?.(id)
  }

  /** Whether the agent has a reply queued that it has not started. */
  pending(): boolean {
    const id = this.sessionId()
    return id !== undefined && !!this.work.pendingReply?.(id)
  }

  /**
   * Calls `end` once the agent has been quiet long enough. Each call starts the wait again. A stop waits only
   * to let the agent's last frames land. A reply the agent has queued counts as open, as T3 Code waits for it.
   * While subagents the turn started work, it reads every few seconds whether they still do, up to the
   * limit of a quiet call.
   */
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
