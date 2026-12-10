import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk"
import { claudeSdk } from "./sdk"
import { ThreadMapper } from "./thread"

/**
 * Where to cut a thread's transcript, for rewinding it or forking it from one of the user's messages.
 * A user message's item id is its uuid in the transcript, so the thread's ids lead into the transcript.
 */
export class Transcript {
  private constructor(
    /** The main conversation, in order. A subagent's messages are left out: they are not part of it. */
    private readonly messages: readonly SessionMessage[],
    /** The uuids of the messages the user sent, which start the turns. */
    private readonly prompts: ReadonlySet<string>,
  ) {}

  static async read(dir: string, sessionId: string): Promise<Transcript> {
    const { getSessionMessages } = await claudeSdk()
    const messages = (await getSessionMessages(sessionId, { dir, includeSystemMessages: true })).filter((message) => !message.parent_tool_use_id)
    const prompts = new ThreadMapper(dir).history(messages).flatMap((item) => (item.type === "user" ? [item.id] : []))
    return new Transcript(messages, new Set(prompts))
  }

  /** The last message before `messageId`, where a rewound thread resumes. Undefined when the message opens the thread. */
  before(messageId: string): string | undefined {
    let index = this.indexOf(messageId) - 1
    // A steer is stored as an attachment, not as a message, so the CLI cannot resume at its uuid.
    // The SDK marks it with a field its types leave out.
    while (index >= 0 && (this.messages[index] as { isQueuedCommand?: boolean }).isQueuedCommand === true) index--
    return this.messages[index]?.uuid
  }

  /** The last message of the turn `messageId` starts, where a fork ends. Undefined when that turn is the last one. */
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
