import type { TurnOutcome } from "@comet/plugin"
import type { ThreadEvent } from "@comet/protocol"
import { namesMessage, resultMessage } from "../engine/turn-items"

interface TurnEnding {
  readonly outcome: TurnOutcome
  readonly held: boolean
}

const NO_RESULT: TurnOutcome = "error"

export class TurnWatch {
  private outcome: TurnOutcome = NO_RESULT
  private held = false
  message?: string
  lastMessage?: string

  take(event: ThreadEvent): TurnEnding | undefined {
    if (event.kind === "item") {
      const item = event.item
      if (item.type === "user" && !item.waiting) this.message = this.lastMessage = item.id
      if (item.type === "result") {
        if (namesMessage(item.id)) this.message = resultMessage(item.id)
        this.outcome = item.stopped ? "interrupted" : item.isError ? "error" : "done"
        this.held = !!item.stopped || item.isError
      }
      if (item.type === "error") {
        this.outcome = "error"
        this.held = true
      }
      return undefined
    }
    if (event.kind !== "status" || event.busy) return undefined
    const end = { outcome: this.outcome, held: this.held }
    this.outcome = NO_RESULT
    this.held = false
    return end
  }
}
