import type { CometTool, ToolGroup } from "../engine/mcp/tool"
import { firstLine, stringField, textStart } from "../platform/text"

const MESSAGE_LIMIT = 120
const INSTRUCTIONS = "When the user asked to be notified, such as when the work is done, call `notify_user`. Never call it unasked."

const messageOf = (input: Record<string, unknown>) => textStart(stringField(input, "message") ?? "", MESSAGE_LIMIT)

export const NOTIFY_USER: CometTool = {
  name: "notify_user", autoApproved: true,
  description: "Sends the user a notification, on this Mac or on their phone if they are away. Call it only if the user asked to be notified. It works once in each turn.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["message"],
    properties: { message: { type: "string", description: `What the user wanted to hear, in one short sentence. Comet cuts it to ${MESSAGE_LIMIT} characters.` } },
  },
  summary: (input) => firstLine(messageOf(input)),
  label: (summary, done) => `${done ? "Notified you" : "Notifying you"}${summary ? `: ${summary}` : ""}`,
}

export const notifyTools = (notify: (message: string) => void): ToolGroup => ({
  instructions: INSTRUCTIONS, tools: [NOTIFY_USER],
  call: async (_, input) => {
    const message = messageOf(input)
    if (!message) throw new Error("`message` is what the user reads. It cannot be empty.")
    notify(message)
    return { text: "Comet has the message for the user." }
  },
})
