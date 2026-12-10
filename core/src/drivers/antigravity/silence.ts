import { Silence } from "../../engine/silence"
import type { SessionUpdate, ToolCall } from "./protocol"

export interface SilenceWatch {
  readonly limitMs: number
  watchReply(sessionId: string): () => boolean
}

export class PromptSilence {
  private readonly calls = new Set<string>()
  private readonly silence: Silence

  constructor(
    limitMs: number,
    private readonly call: (toolCallId: string) => ToolCall | undefined,
    asking: () => boolean,
    over: () => void,
  ) {
    this.silence = new Silence(limitMs, () => asking() || this.working(), over)
  }

  take(update: SessionUpdate) {
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") this.calls.add(update.toolCallId)
    this.restart()
  }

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
