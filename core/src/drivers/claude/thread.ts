import type { SDKAPIRetryMessage, SDKAssistantMessage, SDKMessage, SDKMessageOrigin, SDKResultMessage, SessionMessage } from "@anthropic-ai/claude-agent-sdk"
import { IMAGE_TYPES, type ImageAttachment, type Step, type StepKind, type TextEdit, type ThreadEvent, type ThreadItem } from "@comet/protocol"
import { NULL_PRESENTER, type CometToolPresenter } from "../../engine/driver"
import { commandLabel, cutOutput, cutSummary, editStep, PLAN_UPDATED, planText, relativeTo, thought, tool as makeTool, unfinishedResult, type BareStep, type FileChange, type PlanItem } from "../../engine/steps"
import { startsWithWrapper } from "../../engine/prompt-wrappers"
import { errorItem, resultId, selfStartedItem } from "../../engine/turn-items"
import { isRecord, stringField, textStart, trimString } from "../../platform/text"
import { modelLabel } from "./models"
import { ASK_USER_QUESTION, cometTool, EXIT_PLAN_MODE, proposedPlan } from "./requests"

type ToolItem = Extract<ThreadItem, { type: "tool" }>
type BareTool = Extract<BareStep, { type: "tool" }>
export const CONVERSATION_NOT_FOUND = "No conversation found with session ID:"
export const ownedBySubagent = (message: SDKMessage) => (message as { owned_by_subagent?: unknown }).owned_by_subagent === true
export const signsOut = (message: SDKMessage) => message.type === "assistant" && !message.parent_tool_use_id && message.error === "authentication_failed"

// The SDK drops the flag on compaction summaries and synthetic API errors in stored transcripts, so their text identifies them.
const SUMMARY_FIELDS = ["command", "file_path", "notebook_path", "pattern", "path", "url", "query", "description", "skill"]
const PLAN_TOOLS = new Set(["TodoWrite", "TaskCreate", "TaskUpdate", "TaskList"])
const PLAN_STATUSES: Readonly<Record<string, PlanItem["status"]>> = { pending: "pending", in_progress: "inProgress", completed: "completed" }
const CHANGE_BY_TOOL: Readonly<Record<string, FileChange>> = { Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", Write: "write" }
const KIND_BY_TOOL: Readonly<Record<string, StepKind>> = { Bash: "command", BashOutput: "command", KillShell: "command", Read: "read", Grep: "search", Glob: "search", WebSearch: "web", WebFetch: "web" }
const TOOL_LABELS: Readonly<Record<string, (target: string, step: BareTool) => string>> = {
  Bash: (_, s) => commandLabel(s.summary, s.result), Read: (t) => `Read ${t}`, Grep: (t) => `Searched ${t}`, Glob: (t) => `Searched files ${t}`,
  WebSearch: (t) => `Searched the web for ${t}`, WebFetch: (t) => `Fetched ${t}`, TodoWrite: () => PLAN_UPDATED, TaskCreate: () => PLAN_UPDATED,
  TaskUpdate: () => PLAN_UPDATED, TaskList: () => "Read the plan", [EXIT_PLAN_MODE]: () => "Proposed a plan",
  [ASK_USER_QUESTION]: (_, s) => (s.result ? "Asked a question" : "Asking a question"), Task: (t) => `Started an agent: ${t}`, Agent: (t) => `Started an agent: ${t}`,
}
const RETRY_REASONS: Partial<Record<SDKAPIRetryMessage["error"], string>> = {
  rate_limit: "Rate limited", overloaded: "The API is overloaded", server_error: "The API had an error", authentication_failed: "Authentication failed", billing_error: "A billing problem",
}
const API_STATUS_ERRORS: Readonly<Record<number, string>> = { 429: "Claude's API rate limit was reached. Try again later.", 529: "Claude's API is overloaded. Try again shortly." }
const item = (found: ThreadItem): ThreadEvent => ({ kind: "item", item: found })
const textBlocks = (content: unknown) => typeof content === "string" ? content : Array.isArray(content) ? content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n") : ""
const planEntry = (step: unknown, status: unknown): PlanItem[] => { const text = trimString(step), k = typeof status === "string" && Object.hasOwn(PLAN_STATUSES, status) ? PLAN_STATUSES[status] : undefined; return text && k ? [{ step: text, status: k }] : [] }

export function toolStep(found: BareTool, presenter: CometToolPresenter = NULL_PRESENTER): Extract<Step, { type: "tool" }> {
  const step = found.name === EXIT_PLAN_MODE && found.result ? { ...found, result: { ...found.result, output: found.summary } } : found
  const change = Object.hasOwn(CHANGE_BY_TOOL, step.name) ? CHANGE_BY_TOOL[step.name]! : undefined
  if (change) return editStep(step, change, step.file ?? step.summary)
  const target = step.file ?? step.summary, comet = cometTool(step.name, presenter.serverName)
  const label = Object.hasOwn(TOOL_LABELS, step.name) ? TOOL_LABELS[step.name]!(target, step) : comet ? presenter.label(comet, step.summary, !!step.result) : `${step.name} ${target}`.trim()
  return makeTool(step, KIND_BY_TOOL[step.name] ?? "other", label)
}

export function toolItem(dir: string, id: string, name: string, input: Record<string, unknown>, presenter: CometToolPresenter = NULL_PRESENTER): ToolItem {
  const edits: TextEdit[] | undefined =
    name === "Edit" ? [{ before: String(input.old_string ?? ""), after: String(input.new_string ?? "") }]
    : name === "Write" ? [{ before: "", after: String(input.content ?? "") }]
    : name === "NotebookEdit" ? (input.edit_mode === "delete" ? undefined : [{ before: "", after: String(input.new_source ?? "") }])
    : name === "MultiEdit" && Array.isArray(input.edits) ? input.edits.map((e: Record<string, unknown>) => ({ before: String(e.old_string ?? ""), after: String(e.new_string ?? "") })) : undefined
  const field = SUMMARY_FIELDS.find((k) => typeof input[k] === "string"), comet = cometTool(name, presenter.serverName)
  const summary = (comet && presenter.summary(comet, input)) ?? proposedPlan(name, input) ?? (field ? relativeTo(dir, String(input[field])) : cutSummary(JSON.stringify(input)))
  const opened = comet && presenter.opened(comet, input)
  const filePath = name === "NotebookEdit" ? (input.notebook_path ?? input.file_path) : input.file_path
  return toolStep({ type: "tool", id, name, summary, ...(edits ? { file: relativeTo(dir, String(filePath ?? "")), edits } : {}), ...(opened ? { opened } : {}) }, presenter)
}

function updatePlan(tasks: Map<string, PlanItem>, name: string, input: Record<string, unknown>, text: string, structured: unknown): Map<string, PlanItem> | readonly PlanItem[] | undefined {
  if (name === "TodoWrite") return Array.isArray(input.todos) ? input.todos.flatMap((t) => (isRecord(t) ? planEntry(t.content, t.status) : [])) : undefined
  if (name === "TaskList") {
    const listed = isRecord(structured) ? structured.tasks : undefined
    return Array.isArray(listed) ? new Map(listed.flatMap((t) => { const id = stringField(t, "id"); return id && isRecord(t) ? planEntry(t.subject, t.status).map((p) => [id, p] as const) : [] })) : undefined
  }
  if (name === "TaskCreate") {
    const made = isRecord(structured) ? structured.task : undefined, m = /^Task #(\S+) created successfully: (.+)$/s.exec(text)
    const id = stringField(made, "id") ?? m?.[1], subject = stringField(made, "subject") ?? m?.[2]?.trim() ?? stringField(input, "subject")
    return id && subject ? new Map(tasks).set(id, { step: subject, status: "pending" }) : undefined
  }
  const id = stringField(input, "taskId"), task = id ? tasks.get(id) : undefined
  if (name !== "TaskUpdate" || !id || !task) return undefined
  const next = new Map(tasks)
  if (input.status === "deleted") next.delete(id)
  else next.set(id, { step: stringField(input, "subject") ?? task.step, status: typeof input.status === "string" && Object.hasOwn(PLAN_STATUSES, input.status) ? PLAN_STATUSES[input.status]! : task.status })
  return next
}

export class ThreadMapper {
  private readonly tools = new Map<string, ToolItem>()
  private readonly planInputs = new Map<string, Record<string, unknown>>()
  private readonly madeBy = new Map<string, string[]>()
  private planTasks = new Map<string, PlanItem>()
  private state: { streaming?: string; lastReply?: { readonly id: string; text: string; readonly at?: number }; compacting?: string; wake?: string; pluginErrors?: string; retrying: boolean; signedOut: boolean } = { retrying: false, signedOut: false }
  constructor(private readonly dir: string, private readonly presenter: CometToolPresenter = NULL_PRESENTER) {}

  map(message: SDKMessage, at?: number, idle = false): ThreadEvent[] {
    if (message.type === "system") return this.mapSystem(message, at, idle)
    if (message.type === "stream_event") {
      if (message.parent_tool_use_id) return []
      const { event, uuid } = message
      if (event.type === "message_start" && this.state.retrying) { this.state.retrying = false; return [{ kind: "status", busy: true }] }
      if (event.type === "content_block_start" && event.content_block.type === "text") { this.state.streaming = uuid; this.state.lastReply = { id: uuid, text: "" }; return [item({ type: "text", id: uuid, text: "", done: false })] }
      if (event.type === "content_block_delta" && event.delta.type === "text_delta" && this.state.streaming) { if (this.state.lastReply?.id === this.state.streaming) this.state.lastReply.text += event.delta.text; return [{ kind: "text.delta", id: this.state.streaming, delta: event.delta.text }] }
      return []
    }
    if (message.type === "assistant") {
      if (message.parent_tool_use_id) return []
      this.state.lastReply = undefined; if (signsOut(message)) this.state.signedOut = true
      if ((message as { is_api_error_message?: unknown }).is_api_error_message === true) return this.remove(message.supersedes)
      return [...this.remove(message.supersedes), ...this.made(message.uuid, this.mapAssistant(message.message.content, message.uuid, at)).map(item)]
    }
    if (message.type === "user") return message.parent_tool_use_id ? [] : this.made(message.uuid, this.mapToolResults(message.message.content, (message as { tool_use_result?: unknown }).tool_use_result)).map(item)
    if (message.type !== "result") return []
    this.state.streaming = this.state.lastReply = undefined; this.state.retrying = false; this.madeBy.clear()
    const failure = turnFailure(message, this.state.signedOut); this.state.signedOut = false
    return [
      ...(failure ? [item(errorItem(new Error(failure)))] : []),
      item({ type: "result", id: message.uuid, durationMs: message.duration_ms, isError: message.is_error, ...(message.subtype === "success" && message.structured_output !== undefined ? { output: message.structured_output } : {}) }),
    ]
  }

  private mapSystem(message: Extract<SDKMessage, { type: "system" }>, at: number | undefined, idle: boolean): ThreadEvent[] {
    if (message.subtype === "init") {
      const wake = this.state.wake; this.state.wake = undefined
      const self = idle ? [item(selfStartedItem(message.uuid, wake || "Claude Code started a turn on its own.", at)), { kind: "status" as const, busy: true }] : []
      let pluginNotice: ThreadEvent[] = []
      if (!message.plugin_errors?.length) this.state.pluginErrors = undefined
      else {
        const clean = (s: string) => { const p = s.replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, " ").trim(); return p.length > 300 ? `${textStart(p, 300)}...` : p }
        const text = `${message.plugin_errors.length === 1 ? "A plugin" : "Plugins"} did not load.\n${message.plugin_errors.map((e) => `${clean(e.plugin)}: ${clean(e.message)}`).join("\n")}`
        if (text !== this.state.pluginErrors) pluginNotice = [item({ type: "notice", id: `plugin-errors:${message.uuid}`, text: (this.state.pluginErrors = text), warning: true })]
      }
      return [{ kind: "init", model: modelLabel(message.model) }, ...self, ...pluginNotice]
    }
    if (message.subtype === "task_notification") { if (idle && !ownedBySubagent(message)) this.state.wake = message.summary; return [] }
    if (message.subtype === "local_command_output") return [item({ type: "text", id: message.uuid, text: message.content, done: true, ...(at !== undefined ? { at } : {}) })]
    if (message.subtype === "status") {
      if (message.status === "compacting" && !this.state.compacting) return [item({ type: "compaction", id: (this.state.compacting = `compaction:${message.uuid}`), status: "running" })]
      if (message.compact_result === "failed" && this.state.compacting) { const id = this.state.compacting; this.state.compacting = undefined; return [item({ type: "compaction", id, status: "failed", ...(message.compact_error ? { error: message.compact_error } : {}) })] }
      return []
    }
    if (message.subtype === "compact_boundary") {
      const id = this.state.compacting ?? `compaction:${message.uuid}`, { pre_tokens: preTokens, post_tokens: postTokens } = message.compact_metadata; this.state.compacting = undefined
      return [item({ type: "compaction", id, status: "done", preTokens, ...(postTokens ? { postTokens } : {}) })]
    }
    if (message.subtype === "informational") {
      if (message.level === "info" || (message.level === "notice" && message.content.startsWith("Stop says: ") && !message.prevent_continuation)) return []
      const stopsTurn = !!message.prevent_continuation
      return [item({ type: "notice", id: message.uuid, text: message.content, warning: message.level === "warning" || stopsTurn, ...(stopsTurn ? { stopsTurn } : {}) })]
    }
    if (message.subtype === "model_refusal_fallback") return [...this.remove(message.retracted_message_uuids), item({ type: "notice", id: message.uuid, text: message.content, warning: true })]
    if (message.subtype === "api_retry") { this.state.retrying = true; return [{ kind: "retry", attempt: message.attempt, maxRetries: message.max_retries, delayMs: message.retry_delay_ms, error: RETRY_REASONS[message.error] ?? (message.error_status ? `The API answered ${message.error_status}` : "The request failed") }] }
    return []
  }
  // Claude Code replaces a refused or unparseable response with a later message, so drop the earlier items.
  private remove(uuids: readonly string[] | undefined): ThreadEvent[] {
    const ids = new Set((uuids ?? []).flatMap((u) => this.madeBy.get(u) ?? []))
    for (const u of uuids ?? []) this.madeBy.delete(u)
    if (!ids.size) return []
    for (const id of ids) { this.tools.delete(id); this.planInputs.delete(id) }
    if (this.state.lastReply && ids.has(this.state.lastReply.id)) this.state.lastReply = undefined
    return [{ kind: "items.remove", ids: [...ids] }]
  }
  private made(uuid: string | undefined, items: ThreadItem[]) { if (uuid && items.length) this.madeBy.set(uuid, items.map((i) => i.id)); return items }
  // A steer during streaming ends the reply there, so mark it cut short.
  interruptedReply(at: number): ThreadItem | undefined {
    const reply = this.state.lastReply; this.state.lastReply = this.state.streaming = undefined
    return reply?.text.trim() ? { type: "text", id: reply.id, text: reply.text, done: true, interrupted: true, interruptedReason: "steered", at: reply.at ?? at } : undefined
  }
  private mapAssistant(content: SDKAssistantMessage["message"]["content"], uuid: string, at: number | undefined): ThreadItem[] {
    return content.flatMap((block, index): ThreadItem[] => {
      if (block.type === "text") {
        const id = this.state.streaming ?? `${uuid}:${index}`
        this.state.streaming = undefined; this.state.lastReply = { id, text: block.text, ...(at !== undefined ? { at } : {}) }
        return [{ type: "text", id, text: block.text, done: true, ...(at !== undefined ? { at } : {}) }]
      }
      if (block.type === "thinking") return [thought(`${uuid}:${index}`, block.thinking)]
      if (block.type !== "tool_use") return []
      const comet = cometTool(block.name, this.presenter.serverName), visual = comet && this.presenter.visual(block.id, comet, block.input)
      if (visual) return [visual]
      const tool = toolItem(this.dir, block.id, block.name, block.input as Record<string, unknown>, this.presenter)
      this.tools.set(tool.id, tool); if (PLAN_TOOLS.has(block.name)) this.planInputs.set(tool.id, block.input as Record<string, unknown>)
      return [tool]
    })
  }
  private mapToolResults(content: unknown, structured?: unknown): ThreadItem[] {
    if (!Array.isArray(content)) return []
    const results = content.filter((b) => b.type === "tool_result")
    return results.flatMap((block): ThreadItem[] => {
      const tool = this.tools.get(String(block.tool_use_id)); if (!tool) return []
      this.tools.delete(tool.id); const input = this.planInputs.get(tool.id); this.planInputs.delete(tool.id)
      const raw = typeof block.content === "string" ? block.content : Array.isArray(block.content) ? block.content.map((p: { type: string; text?: string }) => (p.type === "text" ? p.text : `[${p.type}]`)).join("\n") : ""
      const clean = raw.replace(/^\s*<tools-used-before-summary>[^<]*<\/tools-used-before-summary>\s*/, "")
      const frame = /^\[Subagent hand-back\] The text below is the final report of a subagent [^\n]* The report follows:\n/
      const text = frame.test(clean) ? clean.replace(frame, "").replace(/(?:^|\n)<usage>[^<]*<\/usage>\s*$/, "").replace(/(?:^|\n)agentId: ([\w-]+) \(use SendMessage with to: '\1'[^\n]*\)\s*$/, "").replace(/^ {2}/gm, "") : clean
      const isError = Boolean(block.is_error), updated = input && !isError ? updatePlan(this.planTasks, tool.name, input, text, results.length === 1 ? structured : undefined) : undefined
      if (updated instanceof Map) this.planTasks = updated
      const plan = updated ? planText(updated instanceof Map ? [...updated.values()] : updated) : undefined
      return [toolStep(plan ? { ...tool, summary: plan.summary, result: { output: plan.output, isError } } : { ...tool, result: { output: cutOutput(text), isError } }, this.presenter)]
    })
  }
  settleOpen(end: "failed" | "stopped", at = Date.now()): ThreadItem[] {
    const settled: ThreadItem[] = [...this.tools.values()].map((t) => toolStep({ ...t, result: unfinishedResult(end) }, this.presenter))
    this.tools.clear(); this.planInputs.clear()
    if (this.state.compacting) { settled.push({ type: "compaction", id: this.state.compacting, status: end }); this.state.compacting = undefined }
    if (this.state.streaming) {
      const text = this.state.lastReply?.id === this.state.streaming ? this.state.lastReply.text : ""
      settled.push({ type: "text", id: this.state.streaming, text, done: true, ...(text.trim() ? { interrupted: true, interruptedReason: end } : {}), at: this.state.lastReply?.at ?? at })
      this.state.streaming = this.state.lastReply = undefined
    }
    return settled
  }

  history(messages: readonly (SessionMessage & { readonly timestamp?: string; readonly origin?: SDKMessageOrigin })[]): ThreadItem[] {
    const items = new Map<string, ThreadItem>(), add = (found: ThreadItem) => items.set(found.id, found)
    let turn: { id: string; start: number; end?: number; stopped?: boolean; failed?: boolean } | undefined, boundary: string | undefined
    const closeTurn = () => { if (turn?.end !== undefined) add({ type: "result", id: resultId(turn.id), durationMs: turn.end - turn.start, isError: !!turn.failed, ...(turn.stopped ? { stopped: true } : {}) }); turn = undefined }
    const openTurn = (id: string, at: number | undefined, user: ThreadItem) => { closeTurn(); if (at !== undefined) turn = { id, start: at }; add(user) }
    for (const stored of messages) {
      if (stored.parent_tool_use_id) continue
      const at = stored.timestamp ? Date.parse(stored.timestamp) : undefined
      if (stored.type === "system") { boundary = stored.uuid; continue }
      if (stored.type === "assistant") {
        if (turn && at !== undefined) turn.end = at
        const msg = stored.message as SDKAssistantMessage["message"], apiErr = msg.model === "<synthetic>" ? textBlocks(msg.content) : undefined
        if (apiErr && /^API Error/.test(apiErr)) { if (turn) turn.failed = true; add({ type: "error", id: stored.uuid, message: apiErr }); continue }
        this.mapAssistant(msg.content, stored.uuid, at).forEach(add)
      } else if (stored.type === "user") {
        const content = (stored.message as { content?: unknown }).content, rawText = textBlocks(content)
        const opener = stored.origin?.kind === "peer" ? (stored.origin.senderTaskId ? "A subagent reported back." : "Another Claude session sent a message.")
          : rawText.trimStart().startsWith("<task-notification>") ? /<summary>([\s\S]*?)<\/summary>/.exec(rawText)?.[1]?.trim() || "A background task finished." : undefined
        if (opener !== undefined) { openTurn(stored.uuid, at, { type: "user", id: stored.uuid, text: opener, selfStarted: true, ...(at !== undefined ? { at } : {}) }); continue }
        const text = (typeof content !== "string" && !Array.isArray(content)) || (Array.isArray(content) && content.some((b) => b.type === "tool_result")) || (rawText.trimStart().startsWith("<") && !startsWithWrapper(rawText.trimStart())) ? undefined : rawText
        if (text === undefined) { this.mapToolResults(content).forEach(add); continue }
        if (/^This session is being continued from a previous conversation/.test(text)) { add({ type: "compaction", id: `compaction:${boundary ?? stored.uuid}`, status: "done" }); boundary = undefined; continue }
        if (text.startsWith("Stop hook feedback:\n")) continue
        if (/^\[Request interrupted by user/.test(text)) { if (turn) turn.stopped = true; continue }
        const images: ImageAttachment[] = Array.isArray(content) ? content.flatMap((b) => (b.type === "image" && b.source?.type === "base64" && IMAGE_TYPES.includes(b.source.media_type) ? [{ mediaType: b.source.media_type, data: b.source.data }] : [])) : []
        openTurn(stored.uuid, at, { type: "user", id: stored.uuid, text, ...(images.length ? { images } : {}), ...(at !== undefined ? { at } : {}) })
      }
    }
    closeTurn()
    return [...items.values()]
  }
}

function turnFailure(result: SDKResultMessage, signedOut: boolean): string | undefined {
  if (result.terminal_reason === "aborted_streaming" || result.terminal_reason === "aborted_tools") return undefined
  if (result.terminal_reason === "prompt_too_long") return "The conversation no longer fits in the model's context window. Run /compact or start a new thread."
  if (result.subtype !== "success") return (result.errors ?? []).filter((e) => !e.startsWith("[ede_diagnostic]") && !e.startsWith(CONVERSATION_NOT_FOUND)).join("\n") || undefined
  if (!result.is_error) return undefined
  if (signedOut && result.api_error_status !== 403) return "Claude Code is signed out. Run `claude` in a terminal to sign in, then send the message again."
  return API_STATUS_ERRORS[result.api_error_status ?? 0] ?? (result.result.trim() || undefined)
}
