import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk"
import { claudeSdk } from "./sdk"
import { ThreadMapper } from "./thread"

export class Transcript {
  private constructor(
    private readonly messages: readonly SessionMessage[],
    private readonly prompts: ReadonlySet<string>,
  ) {}

  static async read(dir: string, sessionId: string): Promise<Transcript> {
    const { getSessionMessages } = await claudeSdk()
    const messages = (await getSessionMessages(sessionId, { dir, includeSystemMessages: true })).filter((message) => !message.parent_tool_use_id)
    const prompts = new ThreadMapper(dir).history(messages).flatMap((item) => (item.type === "user" ? [item.id] : []))
    return new Transcript(messages, new Set(prompts))
  }

  before(messageId: string): string | undefined {
    let index = this.indexOf(messageId) - 1
    while (index >= 0 && (this.messages[index] as { isQueuedCommand?: boolean }).isQueuedCommand === true) index--
    return this.messages[index]?.uuid
  }

  turnEnd(messageId: string): string | undefined {
    const start = this.indexOf(messageId)
    for (let index = start + 1; index < this.messages.length; index++) {
      if (this.prompts.has(this.messages[index]!.uuid)) return this.messages[index - 1]!.uuid
    }
    return undefined
  }

  private indexOf(messageId: string) {
    const index = this.messages.findIndex((message) => message.uuid === messageId)
    if (index < 0 || !this.prompts.has(messageId)) throw new Error("Comet could not find that message in the thread's transcript.")
    return index
  }
}
