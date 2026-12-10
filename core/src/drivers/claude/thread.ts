import type { SDKAPIRetryMessage, SDKAssistantMessage, SDKMessage, SDKMessageOrigin, SDKPartialAssistantMessage, SDKResultMessage, SessionMessage } from "@anthropic-ai/claude-agent-sdk"
import { IMAGE_TYPES, type ImageAttachment, type TextEdit, type ThreadEvent, type ThreadItem } from "@comet/protocol"
import { NULL_PRESENTER, type CometToolPresenter } from "../../engine/driver"
import { cutOutput, cutSummary, planText, relativeTo, thought, unfinishedResult } from "../../engine/steps"
import { textStart } from "../../platform/text"
import { errorItem, resultId, selfStartedItem } from "../../engine/turn-items"
import { modelLabel } from "./models"
import { ClaudePlan, isPlanTool } from "./plans"
import { proposedPlan } from "./requests"
import { cometTool, toolStep } from "./steps"

const INTERRUPTED = /^\[Request interrupted by user/
// The SDK drops the flag on a compaction summary in a stored transcript, so its opening identifies it.
const COMPACT_SUMMARY = /^This session is being continued from a previous conversation/
const STOP_HOOK_FEEDBACK = "Stop hook feedback:\n"
const SELF_STARTED = "Claude Code started a turn on its own."

const TOOLS_USED_NOTE = /^\s*<tools-used-before-summary>[^<]*<\/tools-used-before-summary>\s*/
const HAND_BACK_FRAME = /^\[Subagent hand-back\] The text below is the final report of a subagent [^\n]* The report follows:\n/
const USAGE_TRAILER = /(?:^|\n)<usage>[^<]*<\/usage>\s*$/
const AGENT_ID_TRAILER = /(?:^|\n)agentId: ([\w-]+) \(use SendMessage with to: '\1'[^\n]*\)\s*$/
const REPORT_INDENT = /^ {2}/gm

const SUMMARY_FIELDS = ["command", "file_path", "notebook_path", "pattern", "path", "url", "query", "description", "skill"]
const COMET_WRAPPER = /^<comet-(?:skill|handoff|context)>\n/

const PLUGIN_ERROR_LIMIT = 300
const UNSAFE_CHARACTERS = /[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu

const RETRY_REASONS: Partial<Record<SDKAPIRetryMessage["error"], string>> = {
  rate_limit: "Rate limited",
  overloaded: "The API is overloaded",
  server_error: "The API had an error",
  authentication_failed: "Authentication failed",
  billing_error: "A billing problem",
}

export const CONVERSATION_NOT_FOUND = "No conversation found with session ID:"
const DIAGNOSTIC = "[ede_diagnostic]"
const SYNTHETIC_MODEL = "<synthetic>"
// The SDK drops the flag on this message in a stored transcript, so its model and these words identify it.
const API_ERROR = /^API Error/
const CONTEXT_FULL = "The conversation no longer fits in the model's context window. Run /compact or start a new thread."
const SIGNED_OUT = "Claude Code is signed out. Run `claude` in a terminal to sign in, then send the message again."
const FORBIDDEN = 403
const API_STATUS_ERRORS: Readonly<Record<number, string>> = {
  429: "Claude's API rate limit was reached. Try again later.",
  529: "Claude's API is overloaded. Try again shortly.",
}

type ToolItem = Extract<ThreadItem, { type: "tool" }>

export class ThreadMapper {
  private streaming?: string
  private lastReply?: { readonly id: string; text: string; readonly at?: number }
  private tools = new Map<string, ToolItem>()
  private planInputs = new Map<string, Record<string, unknown>>()
  private plan = new ClaudePlan()
  private madeBy = new Map<string, string[]>()
  private compacting?: string
  private wake?: string
  private pluginErrors?: string
  private retrying = false
  private signedOut = false

  constructor(
    private readonly dir: string,
    private readonly presenter: CometToolPresenter = NULL_PRESENTER,
  ) {}

  map(message: SDKMessage, at?: number, idle = false): ThreadEvent[] {
    switch (message.type) {
      case "system":
        if (message.subtype === "init") return [{ kind: "init", model: modelLabel(message.model) }, ...this.selfStarted(message.uuid, at, idle), ...this.mapPluginErrors(message)]
        if (message.subtype === "task_notification") {
          if (idle && !ownedBySubagent(message)) this.wake = message.summary
          return []
        }
        if (message.subtype === "local_command_output") return [item({ type: "text", id: message.uuid, text: message.content, done: true, ...(at !== undefined ? { at } : {}) })]
        if (message.subtype === "status") return this.mapCompactionStatus(message)
        if (message.subtype === "compact_boundary") {
          const id = this.compacting ?? `compaction:${message.uuid}`
          this.compacting = undefined
          const { pre_tokens: preTokens, post_tokens: postTokens } = message.compact_metadata
          return [item({ type: "compaction", id, status: "done", preTokens, ...(postTokens ? { postTokens } : {}) })]
        }
        if (message.subtype === "informational") return this.mapNotice(message)
        if (message.subtype === "model_refusal_fallback") {
          return [...this.remove(message.retracted_message_uuids), item({ type: "notice", id: message.uuid, text: message.content, warning: true })]
        }
        if (message.subtype === "api_retry") {
          this.retrying = true
          return [{ kind: "retry", attempt: message.attempt, maxRetries: message.max_retries, delayMs: message.retry_delay_ms, error: retryReason(message.error, message.error_status) }]
        }
        return []
      case "stream_event":
        return this.mapStreamEvent(message.event, message.uuid, message.parent_tool_use_id)
      case "assistant":
        if (message.parent_tool_use_id) return []
        this.lastReply = undefined
        if (signsOut(message)) this.signedOut = true
        if (isApiError(message)) return this.remove(message.supersedes)
        return [...this.remove(message.supersedes), ...this.made(message.uuid, this.mapAssistant(message.message.content, message.uuid, at)).map(item)]
      case "user": {
        if (message.parent_tool_use_id) return []
        return this.made(message.uuid, this.mapToolResults(message.message.content, (message as { tool_use_result?: unknown }).tool_use_result)).map(item)
      }
      case "result": {
        this.streaming = undefined
        this.lastReply = undefined
        this.retrying = false
        this.madeBy.clear()
        const failure = turnFailure(message, this.signedOut)
        this.signedOut = false
        return [...(failure ? [item(errorItem(new Error(failure)))] : []), item({ type: "result", id: message.uuid, durationMs: message.duration_ms, isError: message.is_error, ...(message.subtype === "success" && message.structured_output !== undefined ? { output: message.structured_output } : {}) })]
      }
      default:
        return []
    }
  }

  private made(uuid: string | undefined, items: ThreadItem[]): ThreadItem[] {
    if (uuid && items.length) this.madeBy.set(uuid, items.map((found) => found.id))
    return items
  }

  // Claude Code replaces a refused or unparseable response with a later message, so drop the earlier items.
  private remove(uuids: readonly string[] | undefined): ThreadEvent[] {
    const ids = new Set((uuids ?? []).flatMap((uuid) => this.madeBy.get(uuid) ?? []))
    for (const uuid of uuids ?? []) this.madeBy.delete(uuid)
    if (!ids.size) return []
    for (const id of ids) {
      this.tools.delete(id)
      this.planInputs.delete(id)
    }
    if (this.lastReply && ids.has(this.lastReply.id)) this.lastReply = undefined
    return [{ kind: "items.remove", ids: [...ids] }]
  }

  private selfStarted(uuid: string, at: number | undefined, idle: boolean): ThreadEvent[] {
    const summary = this.wake
    this.wake = undefined
    if (!idle) return []
    const opener = item(selfStartedItem(uuid, summary || SELF_STARTED, at))
    return [opener, { kind: "status", busy: true }]
  }

  private mapNotice(message: Extract<SDKMessage, { type: "system"; subtype: "informational" }>): ThreadEvent[] {
    if (message.level === "info") return []
    const stopHookSummary = message.level === "notice" && message.content.startsWith("Stop says: ") && !message.prevent_continuation
    if (stopHookSummary) return []
    const stopsTurn = !!message.prevent_continuation
    return [item({ type: "notice", id: message.uuid, text: message.content, warning: message.level === "warning" || stopsTurn, ...(stopsTurn ? { stopsTurn } : {}) })]
  }

  private mapPluginErrors(message: Extract<SDKMessage, { type: "system"; subtype: "init" }>): ThreadEvent[] {
    const errors = message.plugin_errors
    if (!errors?.length) {
      this.pluginErrors = undefined
      return []
    }
    const lines = errors.map((error) => `${pluginText(error.plugin)}: ${pluginText(error.message)}`)
    const text = `${errors.length === 1 ? "A plugin" : "Plugins"} did not load.\n${lines.join("\n")}`
    if (text === this.pluginErrors) return []
    this.pluginErrors = text
    return [item({ type: "notice", id: `plugin-errors:${message.uuid}`, text, warning: true })]
  }

  // A steer during streaming ends the reply there, so mark it cut short.
  interruptedReply(at: number): ThreadItem | undefined {
    const reply = this.lastReply
    this.lastReply = undefined
    this.streaming = undefined
    if (!reply?.text.trim()) return undefined
    return { type: "text", id: reply.id, text: reply.text, done: true, interrupted: true, at: reply.at ?? at }
  }

  private mapCompactionStatus(message: Extract<SDKMessage, { type: "system"; subtype: "status" }>): ThreadEvent[] {
    if (message.status === "compacting" && !this.compacting) {
      this.compacting = `compaction:${message.uuid}`
      return [item({ type: "compaction", id: this.compacting, status: "running" })]
    }
    if (message.compact_result === "failed" && this.compacting) {
      const id = this.compacting
      this.compacting = undefined
      return [item({ type: "compaction", id, status: "failed", ...(message.compact_error ? { error: message.compact_error } : {}) })]
    }
    return []
  }

  private mapStreamEvent(event: SDKPartialAssistantMessage["event"], uuid: string, parent: string | null): ThreadEvent[] {
    if (parent) return []
    if (event.type === "message_start" && this.retrying) {
      this.retrying = false
      return [{ kind: "status", busy: true }]
    }
    if (event.type === "content_block_start" && event.content_block.type === "text") {
      this.streaming = uuid
      this.lastReply = { id: uuid, text: "" }
      return [item({ type: "text", id: uuid, text: "", done: false })]
    }
    if (event.type === "content_block_delta" && event.delta.type === "text_delta" && this.streaming) {
      if (this.lastReply?.id === this.streaming) this.lastReply.text += event.delta.text
      return [{ kind: "text.delta", id: this.streaming, delta: event.delta.text }]
    }
    return []
  }

  private mapAssistant(content: SDKAssistantMessage["message"]["content"], uuid: string, at: number | undefined): ThreadItem[] {
    return content.flatMap((block, index): ThreadItem[] => {
      if (block.type === "text") {
        const id = this.streaming ?? `${uuid}:${index}`
        this.streaming = undefined
        this.lastReply = { id, text: block.text, ...(at !== undefined ? { at } : {}) }
        return [{ type: "text", id, text: block.text, done: true, ...(at !== undefined ? { at } : {}) }]
      }
      if (block.type === "thinking") {
        return [thought(`${uuid}:${index}`, block.thinking)]
      }
      if (block.type === "tool_use") {
        const comet = cometTool(block.name, this.presenter.serverName)
        const visual = comet && this.presenter.visual(block.id, comet, block.input)
        if (visual) return [visual]
        const tool = toolItem(this.dir, block.id, block.name, block.input as Record<string, unknown>, this.presenter)
        this.tools.set(tool.id, tool)
        if (isPlanTool(block.name)) this.planInputs.set(tool.id, block.input as Record<string, unknown>)
        return [tool]
      }
      return []
    })
  }

  private mapToolResults(content: unknown, structured?: unknown): ThreadItem[] {
    if (!Array.isArray(content)) return []
    const results = content.filter((block) => block.type === "tool_result")
    return results.flatMap((block): ThreadItem[] => {
      const tool = this.tools.get(String(block.tool_use_id))
      if (!tool) return []
      this.tools.delete(tool.id)
      const input = this.planInputs.get(tool.id)
      this.planInputs.delete(tool.id)
      const text = toolOutputText(block.content)
      const isError = Boolean(block.is_error)
      const plan = input && this.plan.after(tool.name, input, { text, isError, ...(results.length === 1 ? { structured } : {}) })
      if (plan) {
        const { summary, output } = planText(plan)
        return [toolStep({ ...tool, summary, result: { output, isError } }, this.presenter)]
      }
      return [toolStep({ ...tool, result: { output: cutOutput(text), isError } }, this.presenter)]
    })
  }

  settleOpen(end: "failed" | "stopped", at = Date.now()): ThreadItem[] {
    const settled: ThreadItem[] = [...this.tools.values()].map((tool) => toolStep({ ...tool, result: unfinishedResult(end) }, this.presenter))
    this.tools.clear()
    this.planInputs.clear()
    if (this.compacting) {
      settled.push({ type: "compaction", id: this.compacting, status: end })
      this.compacting = undefined
    }
    if (this.streaming) {
      const text = this.lastReply?.id === this.streaming ? this.lastReply.text : ""
      settled.push({
        type: "text",
        id: this.streaming,
        text,
        done: true,
        ...(text.trim() ? { interrupted: true } : {}),
        at: this.lastReply?.at ?? at,
      })
      this.streaming = undefined
      this.lastReply = undefined
    }
    return settled
  }

  history(messages: readonly (SessionMessage & { readonly timestamp?: string; readonly origin?: SDKMessageOrigin })[]): ThreadItem[] {
    const items = new Map<string, ThreadItem>()
    const add = (found: ThreadItem) => items.set(found.id, found)
    let turn: { id: string; start: number; end?: number; stopped?: boolean; failed?: boolean } | undefined
    const closeTurn = () => {
      if (turn?.end !== undefined) add({ type: "result", id: resultId(turn.id), durationMs: turn.end - turn.start, isError: !!turn.failed, ...(turn.stopped ? { stopped: true } : {}) })
      turn = undefined
    }
    let boundary: string | undefined
    for (const stored of messages) {
      if (stored.parent_tool_use_id) continue
      const at = stored.timestamp ? Date.parse(stored.timestamp) : undefined
      if (stored.type === "system") {
        boundary = stored.uuid
        continue
      }
      if (stored.type === "assistant") {
        if (turn && at !== undefined) turn.end = at
        const failed = storedApiError(stored.message as SDKAssistantMessage["message"])
        if (failed !== undefined) {
          if (turn) turn.failed = true
          add({ type: "error", id: stored.uuid, message: failed })
          continue
        }
        this.mapAssistant((stored.message as SDKAssistantMessage["message"]).content, stored.uuid, at).forEach(add)
      } else if (stored.type === "user") {
        const content = (stored.message as { content?: unknown }).content
        const opener = selfStartedText(content, stored.origin)
        if (opener !== undefined) {
          closeTurn()
          if (at !== undefined) turn = { id: stored.uuid, start: at }
          add({ type: "user", id: stored.uuid, text: opener, selfStarted: true, ...(at !== undefined ? { at } : {}) })
          continue
        }
        const text = userText(content)
        if (text === undefined) {
          this.mapToolResults(content).forEach(add)
          continue
        }
        if (COMPACT_SUMMARY.test(text)) {
          add({ type: "compaction", id: `compaction:${boundary ?? stored.uuid}`, status: "done" })
          boundary = undefined
          continue
        }
        if (text.startsWith(STOP_HOOK_FEEDBACK)) continue
        if (INTERRUPTED.test(text)) {
          if (turn) turn.stopped = true
          continue
        }
        closeTurn()
        if (at !== undefined) turn = { id: stored.uuid, start: at }
        const images = userImages(content)
        add({ type: "user", id: stored.uuid, text, ...(images.length ? { images } : {}), ...(at !== undefined ? { at } : {}) })
      }
    }
    closeTurn()
    return [...items.values()]
  }
}

const item = (found: ThreadItem): ThreadEvent => ({ kind: "item", item: found })

export const ownedBySubagent = (message: SDKMessage) => (message as { owned_by_subagent?: unknown }).owned_by_subagent === true

export function toolItem(
  dir: string,
  id: string,
  name: string,
  input: Record<string, unknown>,
  presenter: CometToolPresenter = NULL_PRESENTER,
): ToolItem {
  const edits = toolEdits(name, input)
  const field = SUMMARY_FIELDS.find((found) => typeof input[found] === "string")
  const comet = cometTool(name, presenter.serverName)
  const summary = (comet && presenter.summary(comet, input)) ?? proposedPlan(name, input) ?? (field ? relativeTo(dir, String(input[field])) : cutSummary(JSON.stringify(input)))
  const filePath = name === "NotebookEdit" ? (input.notebook_path ?? input.file_path) : input.file_path
  return toolStep({
    type: "tool",
    id,
    name,
    summary,
    ...(edits ? { file: relativeTo(dir, String(filePath ?? "")), edits } : {}),
  }, presenter)
}

function toolEdits(name: string, input: Record<string, unknown>): TextEdit[] | undefined {
  if (name === "Edit") return [{ before: String(input.old_string ?? ""), after: String(input.new_string ?? "") }]
  if (name === "Write") return [{ before: "", after: String(input.content ?? "") }]
  if (name === "NotebookEdit") return input.edit_mode === "delete" ? undefined : [{ before: "", after: String(input.new_source ?? "") }]
  if (name === "MultiEdit" && Array.isArray(input.edits)) {
    return input.edits.map((edit: Record<string, unknown>) => ({ before: String(edit.old_string ?? ""), after: String(edit.new_string ?? "") }))
  }
  return undefined
}

function toolOutputText(content: unknown): string {
  if (typeof content === "string") return subagentReport(content)
  if (Array.isArray(content)) return subagentReport(content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n"))
  return ""
}

function subagentReport(output: string): string {
  const text = output.replace(TOOLS_USED_NOTE, "")
  if (!HAND_BACK_FRAME.test(text)) return text
  return text.replace(HAND_BACK_FRAME, "").replace(USAGE_TRAILER, "").replace(AGENT_ID_TRAILER, "").replace(REPORT_INDENT, "")
}

function userImages(content: unknown): ImageAttachment[] {
  if (!Array.isArray(content)) return []
  return content.flatMap((block) =>
    block.type === "image" && block.source?.type === "base64" && IMAGE_TYPES.includes(block.source.media_type) ? [{ mediaType: block.source.media_type, data: block.source.data }] : [],
  )
}

function selfStartedText(content: unknown, origin: SDKMessageOrigin | undefined): string | undefined {
  if (origin?.kind === "peer") return origin.senderTaskId ? "A subagent reported back." : "Another Claude session sent a message."
  return taskSummary(content)
}

function taskSummary(content: unknown): string | undefined {
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n") : ""
  if (!text.trimStart().startsWith("<task-notification>")) return undefined
  return /<summary>([\s\S]*?)<\/summary>/.exec(text)?.[1]?.trim() || "A background task finished."
}

function pluginText(text: string): string {
  const plain = text.replace(UNSAFE_CHARACTERS, " ").trim()
  return plain.length > PLUGIN_ERROR_LIMIT ? `${textStart(plain, PLUGIN_ERROR_LIMIT)}...` : plain
}

export const signsOut = (message: SDKMessage) => message.type === "assistant" && !message.parent_tool_use_id && message.error === "authentication_failed"

const isApiError = (message: SDKAssistantMessage) => (message as { is_api_error_message?: unknown }).is_api_error_message === true

function storedApiError(message: SDKAssistantMessage["message"]): string | undefined {
  if (message.model !== SYNTHETIC_MODEL) return undefined
  const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
  return API_ERROR.test(text) ? text : undefined
}

function turnFailure(result: SDKResultMessage, signedOut: boolean): string | undefined {
  if (result.terminal_reason === "aborted_streaming" || result.terminal_reason === "aborted_tools") return undefined
  if (result.terminal_reason === "prompt_too_long") return CONTEXT_FULL
  if (result.subtype !== "success") return (result.errors ?? []).filter((error) => !error.startsWith(DIAGNOSTIC) && !error.startsWith(CONVERSATION_NOT_FOUND)).join("\n") || undefined
  if (!result.is_error) return undefined
  if (signedOut && result.api_error_status !== FORBIDDEN) return SIGNED_OUT
  return API_STATUS_ERRORS[result.api_error_status ?? 0] ?? (result.result.trim() || undefined)
}

function retryReason(error: SDKAPIRetryMessage["error"], status: number | null): string {
  return RETRY_REASONS[error] ?? (status ? `The API answered ${status}` : "The request failed")
}

function userText(content: unknown): string | undefined {
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content) && !content.some((block) => block.type === "tool_result")
        ? content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
        : undefined
  if (text === undefined) return undefined
  const trimmed = text.trimStart()
  return trimmed.startsWith("<") && !COMET_WRAPPER.test(trimmed) ? undefined : text
}
