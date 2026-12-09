import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { isSubagentTask } from "./subagents"
import { ownedBySubagent } from "./thread"

/** How long the turn Claude Code owes may take to start. Claude Code 2.1.333 started it within 20 milliseconds. */
export const WAKE_LIMIT_MS = 10_000

/** Asks Claude Code to say when it starts to work and when it rests. It says neither by default. */
export const REPORT_STATE = { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1" }

/**
 * Whether Claude Code owes a turn for a subagent's report, after T3 Code. The running turn reads a report with
 * its next tool result. A report that comes after the last one, such as while the final text is written, reaches
 * the model in a turn Claude Code starts right after the result. With a `schema`, the last tool result is that of
 * the output itself, and no request follows it, so it does not count.
 */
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
    // The owed turn starts. Others may be owed still, so only a rest says that none is.
    if (message.subtype === "init") this.waiting?.end()
    if (message.subtype === "session_state_changed" && message.state === "idle") this.settle()
  }

  /** Resolves once the owed turn has started or none comes. Undefined when none is owed. */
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

  /** Nothing is owed any more, such as once Claude Code rests or its process is gone. */
  settle() {
    this.owed = false
    this.waiting?.end()
  }
}

const hasToolResult = (content: unknown) => Array.isArray(content) && content.some((block) => block.type === "tool_result")
