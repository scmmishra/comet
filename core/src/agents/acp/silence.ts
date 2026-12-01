import type { SessionUpdate, ToolCall } from "./protocol"

/** How often the silence is counted. A count that comes late means the Mac slept, which is not the agent's silence, as in T3 Code. */
const COUNT_MS = 60_000
const LATE_MS = 10_000

/**
 * How long one prompt has been silent, after T3 Code. Any update of the turn starts the count again. It does
 * not count while a call the turn made is open, such as a build that prints nothing or a command in the
 * background, nor while a request waits for the user.
 */
export class Silence {
  /** The calls the turn made, by id. A call that an earlier turn left open does not hold the count. */
  private readonly calls = new Set<string>()
  private timer?: ReturnType<typeof setTimeout>
  private silentMs = 0

  constructor(
    private readonly limitMs: number,
    /** A call as the session knows it now. */
    private readonly call: (toolCallId: string) => ToolCall | undefined,
    private readonly asking: () => boolean,
    private readonly over: () => void,
  ) {}

  /** Follows an update of the turn. */
  take(update: SessionUpdate) {
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") this.calls.add(update.toolCallId)
    this.restart()
  }

  /** Counts from now. */
  restart() {
    this.silentMs = 0
    this.count()
  }

  clear() {
    clearTimeout(this.timer)
  }

  private count() {
    this.clear()
    const step = Math.min(COUNT_MS, this.limitMs - this.silentMs)
    const from = Date.now()
    this.timer = setTimeout(() => {
      const slept = Date.now() - from > step + LATE_MS
      if (slept || this.asking() || this.working()) return this.restart()
      this.silentMs += step
      if (this.silentMs >= this.limitMs) this.over()
      else this.count()
    }, step)
  }

  private working() {
    return [...this.calls].some((id) => {
      const status = this.call(id)?.status
      return status !== "completed" && status !== "failed"
    })
  }
}
