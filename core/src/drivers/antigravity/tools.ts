import type { PermissionMode, StepKind, ThreadEvent, ThreadItem } from "@comet/protocol"
import { cometToolPolicy, NULL_PRESENTER, presentCometTool, type CometToolPresenter, type ToolPolicyScope } from "../../engine/driver"
import { commandLabel, cutOutput, cutSummary, editStep, PLAN_UPDATED, relativeTo, thought, thoughtLine, thoughtLineSettled, tool, unfinishedResult } from "../../engine/steps"
import { clampPercent } from "../../engine/usage"
import { parseJson } from "../../platform/data-files"
import { isRecord, stringField } from "../../platform/text"
import { argument, childCallTitle } from "./children"
import type { SessionUpdate, ToolCall, ToolKind } from "./protocol"

const SIMPLE_KINDS: Partial<Record<ToolKind, readonly [string, StepKind, string, boolean]>> = {
  read: ["Read", "read", "Read", true], search: ["Search", "search", "Searched", false], fetch: ["Fetch", "web", "Fetched", false],
}
const PROXIED_TITLE = /^MCP Tool (\w+)\??$/
const mcpPatterns = new Map<string, RegExp>()
export const mcpToolPattern = (serverName: string): RegExp =>
  mcpPatterns.get(serverName) ?? mcpPatterns.set(serverName, new RegExp(`^Run mcp_${serverName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}_(\\w+)\\??$`)).get(serverName)!

export interface ToolReader {
  command(call: ToolCall): string | undefined; output(call: ToolCall): string | undefined
  title?(call: ToolCall): string | undefined; updatesPlan?(call: ToolCall): boolean; exitCode?(call: ToolCall): number | undefined
}
export const acpToolReader: ToolReader = {
  command: (call) => stringField(call.rawInput, "command"),
  output(call) {
    const text = (call.content ?? []).flatMap((e) => (e.type === "content" && e.content.type === "text" ? [e.content.text] : []))
    return text.length ? text.join("\n") : typeof call.rawOutput === "string" ? call.rawOutput : undefined
  },
}
const firstField = (raw: unknown, keys: readonly string[]) => keys.map((k) => stringField(raw, k)).find((v) => v !== undefined)
export const antigravityTools: ToolReader = {
  command: (call) => firstField(call.rawInput, ["CommandLine", "command_line", "commandLine", "command"]) ?? firstField(call.rawOutput, ["commandLine", "command_line"]),
  output: (call) => firstField(call.rawOutput, ["combinedOutput", "combined_output"]) ?? acpToolReader.output(call),
  updatesPlan: (call) => (!call.kind || call.kind === "other") && call.title?.trim() === "Run update_steps",
  exitCode(call) {
    const raw = isRecord(call.rawOutput) ? call.rawOutput : {}
    const field = ["exitCode", "exit_code"].map((k) => raw[k]).find((v): v is number => typeof v === "number")
    if (field !== undefined) return field
    const m = /^Command exited with code (-?\d+)\.$/m.exec(acpToolReader.output(call) ?? "")
    return m ? Number(m[1]) : undefined
  },
  title: childCallTitle,
}
export interface CometCall { readonly tool?: string; readonly input: unknown }
// agy 1.5.26 and newer call a client's MCP tools through call_mcp_tool, titled "MCP Tool <tool>", whose rawInput names the server and the tool.
// Older agy, and a server agy loads eagerly, title the call "Run mcp_<server>_<tool>".
export function cometCall(call: ToolCall, serverName: string): CometCall | undefined {
  const title = call.title?.trim() ?? "", proxied = PROXIED_TITLE.exec(title)?.[1]
  if (antigravityTools.command(call) !== undefined) return undefined
  if (proxied !== undefined) {
    if (argument(call.rawInput, "ServerName") !== serverName || argument(call.rawInput, "ToolName") !== proxied) return undefined
    const input = isRecord(call.rawInput) ? call.rawInput.Arguments : undefined
    return { tool: proxied, input: typeof input === "string" ? (parseJson(input) ?? input) : input }
  }
  if (call.kind === "execute" || !title.startsWith(`Run mcp_${serverName}_`)) return undefined
  const tool = mcpToolPattern(serverName).exec(title)?.[1]
  return { ...(tool ? { tool } : {}), input: call.rawInput }
}
// agy asks before every MCP call, even one its Auto review has cleared. So in Auto, Comet lets all of its own tools through.
export const allowsCometTool = (call: ToolCall, tools: ToolPolicyScope, mode: PermissionMode) => {
  const own = cometCall(call, tools.name)
  return own !== undefined && (mode === "auto" || cometToolPolicy(tools, own.tool) === "auto-approve")
}

export function toolItem(dir: string, call: ToolCall, reader: ToolReader, unfinished?: Extract<ThreadItem, { type: "tool" }>["result"], presenter: CometToolPresenter = NULL_PRESENTER): ThreadItem {
  const command = reader.command(call), kind: ToolKind = call.kind ?? (command ? "execute" : "other")
  const shortTitle = cutSummary(reader.title?.(call) ?? (call.title?.trim() || kind))
  const path = call.locations?.[0]?.path ?? call.content?.find((e) => e.type === "diff")?.path, target = path ? relativeTo(dir, path) : shortTitle
  const failed = call.status === "failed" || (call.status === "completed" && kind === "execute" && (reader.exitCode?.(call) ?? 0) !== 0)
  const result = unfinished ?? (call.status === "completed" || call.status === "failed" ? { output: cutOutput(reader.output(call) ?? ""), isError: failed } : undefined)
  const step = (name: string, stepKind: StepKind, summary: string, label: string) => tool({ type: "tool", id: call.toolCallId, name, summary, ...(result ? { result } : {}) }, stepKind, label)
  const own = cometCall(call, presenter.serverName)
  const presented = own?.tool ? presentCometTool(presenter, call.toolCallId, own.tool, own.input, !!result, result) : undefined
  if (presented) return presented
  if (reader.updatesPlan?.(call)) return step(shortTitle, "other", shortTitle, PLAN_UPDATED)
  if (kind === "execute") return step("Bash", "command", command ?? shortTitle, commandLabel(command ?? shortTitle, result))
  if (kind === "edit" || kind === "delete" || kind === "move") {
    const edits = (call.content ?? []).flatMap((e) => (e.type === "diff" ? [{ before: e.oldText ?? "", after: e.newText }] : []))
    return editStep({ type: "tool", id: call.toolCallId, name: "Edit", summary: target, ...(path ? { file: target } : {}), ...(edits.length ? { edits } : {}), ...(result ? { result } : {}) }, kind, target)
  }
  const simple = SIMPLE_KINDS[kind]
  if (simple) { const s = simple[3] ? target : shortTitle; return step(simple[0], simple[1], s, `${simple[2]} ${s}`) }
  return step(shortTitle, "other", shortTitle, shortTitle)
}

type CompactionState = "running" | "done" | "failed" | "stopped"
const item = (found: ThreadItem): ThreadEvent => ({ kind: "item", item: found })
const compactionStatus = (s: string): CompactionState => (s === "completed" ? "done" : s === "failed" ? "failed" : s === "cancelled" ? "stopped" : "running")

export class UpdateMapper {
  private text?: { readonly id: string; text: string }
  private thinking?: { readonly id: string; text: string; label: string; settled: boolean }
  private replyEnded = false; private lastTokens?: number
  private tools = new Map<string, ToolCall>()
  private readonly openTools = new Set<string>()
  private compactions = new Map<string, { status: CompactionState; readonly preTokens?: number }>()
  constructor(private readonly dir: string, private readonly reader: ToolReader, private readonly presenter: CometToolPresenter = NULL_PRESENTER) {}

  map(update: SessionUpdate, at: number): ThreadEvent[] {
    const prefix = (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") && this.replyEnded ? this.finish(at) : []
    switch (update.sessionUpdate) {
      case "agent_message_chunk": return [...prefix, ...(update.content.type === "text" ? this.addText(update.content.text) : [])]
      case "agent_thought_chunk": return [...prefix, ...(update.content.type === "text" ? [...this.endText(at), this.addThought(update.content.text)] : [])]
      case "tool_call":
      case "tool_call_update": {
        const prior = this.tools.has(update.toolCallId) ? [] : this.finish(at), { sessionUpdate: _, ...patch } = update
        const call: ToolCall = { ...this.tools.get(patch.toolCallId), ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== null && v !== undefined)), toolCallId: patch.toolCallId }
        this.tools.set(call.toolCallId, call)
        if (call.status === "completed" || call.status === "failed") this.openTools.delete(call.toolCallId)
        else this.openTools.add(call.toolCallId)
        return [...prior, item(toolItem(this.dir, call, this.reader, undefined, this.presenter))]
      }
      case "compaction_update": {
        const status = compactionStatus(update.status)
        return [...(this.compactions.has(update.compactionId) ? [] : this.finish(at)), item(this.updateCompaction(update.compactionId, status, update.error)), ...(status === "done" ? [{ kind: "context" as const, reading: null }] : [])]
      }
      case "compaction_summary_chunk": return this.compactions.has(update.compactionId) ? [] : [...this.finish(at), item(this.updateCompaction(update.compactionId, "running"))]
      case "usage_update":
        if (update.size <= 0) return []
        this.lastTokens = update.used
        return [{ kind: "context", reading: { percent: clampPercent(Math.round((update.used / update.size) * 100)), tokens: update.used, maxTokens: update.size } }]
      default: return []
    }
  }

  finish(at: number): ThreadEvent[] { this.thinking = undefined; this.replyEnded = false; return this.endText(at) }
  endReply() { this.replyEnded = true }
  call = (toolCallId: string) => this.tools.get(toolCallId)
  takeLastTokens(clear = false) { const t = this.lastTokens; if (clear) this.lastTokens = undefined; return t }
  dropText(matches: (text: string) => boolean): ThreadEvent[] { if (!this.text || !matches(this.text.text)) return []; const id = this.text.id; this.text = undefined; return [{ kind: "items.remove", ids: [id] }] }
  // A live agent may finish calls it started, so `pendingOnly` ends only the unstarted ones.
  endTools(end: "failed" | "stopped", pendingOnly = false): ThreadEvent[] {
    const out: ThreadEvent[] = []
    for (const id of [...this.openTools]) {
      const known = this.tools.get(id)
      if (!known || (pendingOnly && (known.status ?? "pending") !== "pending")) continue
      const call: ToolCall = { ...known, status: "failed" }
      this.tools.set(id, call)
      this.openTools.delete(id)
      out.push(item(toolItem(this.dir, call, this.reader, unfinishedResult(end), this.presenter)))
    }
    return out
  }
  clearClosed() {
    for (const [id, call] of this.tools) {
      if (call.status === "completed" || call.status === "failed") { this.tools.delete(id); this.openTools.delete(id) }
    }
    for (const [id, c] of this.compactions) if (c.status !== "running") this.compactions.delete(id)
  }
  endCompactions(end: "failed" | "stopped"): ThreadEvent[] {
    return [...this.compactions.entries()].flatMap(([id, e]) => e.status !== "running" ? [] : ((e.status = end), [item({ type: "compaction", id: `compaction:${id}`, status: end, ...(e.preTokens !== undefined ? { preTokens: e.preTokens } : {}) })]))
  }

  private endText(at: number): ThreadEvent[] { const t = this.text; this.text = undefined; return t ? [item({ type: "text", id: t.id, text: t.text, done: true, at })] : [] }
  private addText(chunk: string): ThreadEvent[] {
    this.thinking = undefined
    if (this.text) { this.text.text += chunk; return [{ kind: "text.delta", id: this.text.id, delta: chunk }] }
    return [item({ type: "text", id: (this.text = { id: crypto.randomUUID(), text: chunk }).id, text: chunk, done: false })]
  }
  private addThought(chunk: string): ThreadEvent {
    if (!this.thinking) { const c = thought(crypto.randomUUID(), chunk); this.thinking = { id: c.id, text: chunk, label: c.label, settled: thoughtLineSettled(chunk) }; return item(c) }
    this.thinking.text += chunk
    if (this.thinking.settled) return { kind: "thought.delta", id: this.thinking.id, delta: chunk }
    const label = thoughtLine(this.thinking.text), changed = label !== this.thinking.label
    this.thinking.label = label; this.thinking.settled = thoughtLineSettled(this.thinking.text)
    return { kind: "thought.delta", id: this.thinking.id, delta: chunk, ...(changed ? { label } : {}) }
  }
  private updateCompaction(id: string, status: CompactionState, error?: string | null): ThreadItem {
    const preTokens = this.compactions.has(id) ? this.compactions.get(id)!.preTokens : this.lastTokens
    this.compactions.set(id, { status, ...(preTokens !== undefined ? { preTokens } : {}) })
    if (status === "done") this.lastTokens = undefined
    return { type: "compaction", id: `compaction:${id}`, status, ...(preTokens !== undefined ? { preTokens } : {}), ...(status === "failed" && error ? { error } : {}) }
  }
}
