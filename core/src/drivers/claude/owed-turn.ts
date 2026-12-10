import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { isSubagentTask } from "./subagents"
import { ownedBySubagent } from "./thread"

export const WAKE_LIMIT_MS = 10_000

export const REPORT_STATE = { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1" }

export class OwedTurn {
  private readonly subagents = new Set<string>()
  private owed = false
  private waiting?: { readonly promise: Promise<void>; readonly end: () => void }

  constructor(private readonly schema: boolean) {}

  handle(message: SDKMessage) {
    if (message.type === "user" && !message.parent_tool_use_id && !this.schema && hasToolResult(message.message.content)) this.owed = false
    if (message.type !== "system") return
    if (message.subtype === "task_started" && isSubagentTask(message.task_type)) this.subagents.add(message.task_id)
    if (message.subtype === "task_notification" && this.subagents.has(message.task_id) && !ownedBySubagent(message)) this.owed = true
    if (message.subtype === "init") this.waiting?.end()
    if (message.subtype === "session_state_changed" && message.state === "idle") this.settle()
  }

  wait(): Promise<void> | undefined {
    if (!this.owed) return undefined
    if (this.waiting) return this.waiting.promise
    const { promise, resolve } = Promise.withResolvers<void>()
    const limit = setTimeout(() => this.settle(), WAKE_LIMIT_MS)
    const end = () => {
      clearTimeout(limit)
      this.waiting = undefined
      resolve()
    }
    this.waiting = { promise, end }
    return promise
  }

  settle() {
    this.owed = false
    this.waiting?.end()
  }
}

const hasToolResult = (content: unknown) => Array.isArray(content) && content.some((block) => block.type === "tool_result")
