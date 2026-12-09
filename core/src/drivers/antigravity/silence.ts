import { Silence } from "../../engine/silence"
import type { SessionUpdate, ToolCall } from "./protocol"

/** What ends a prompt the agent went silent on. */
export interface SilenceWatch {
  /** How long a prompt may be silent while the agent has nothing to wait for. */
  readonly limitMs: number
  /** Notes where a session stands before a prompt. The answer says whether the agent has finished its reply to it. Neither may throw. */
  watchReply(sessionId: string): () => boolean
}

/**
 * How long one prompt has been silent. Any update of the turn starts the count again. It does not count while
 * a call the turn made is open, such as a build that prints nothing or a command in the background, nor while
 * a request waits for the user.
 */
export class PromptSilence {
  /** The calls the turn made, by id. A call that an earlier turn left open does not hold the count. */
  private readonly calls = new Set<string>()
  private readonly silence: Silence

  constructor(
    limitMs: number,
    /** A call as the session knows it now. */
    private readonly call: (toolCallId: string) => ToolCall | undefined,
    asking: () => boolean,
    over: () => void,
  ) {
    this.silence = new Silence(limitMs, () => asking() || this.working(), over)
  }

  /** Follows an update of the turn. */
  take(update: SessionUpdate) {
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") this.calls.add(update.toolCallId)
    this.restart()
  }

  /** Counts from now. */
  restart() {
    this.silence.restart()
  }

  clear() {
    this.silence.clear()
  }

  private working() {
    return [...this.calls].some((id) => {
      const status = this.call(id)?.status
      return status !== "completed" && status !== "failed"
    })
  }
}
