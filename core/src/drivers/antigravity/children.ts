import { lstatSync, readdirSync } from "node:fs"
import { join } from "node:path"
import type { StepKind, ThreadItem } from "@comet/protocol"
import type { Emit } from "../../engine/driver"
import { commandLabel, thought, tool } from "../../engine/steps"
import { SubagentTracker } from "../../engine/subagents"
import { parseJson, readNewJsonlLines, type JsonlCursor } from "../../platform/data-files"
import { firstLine, isRecord, stringField, trimString } from "../../platform/text"
import type { ToolCall } from "./protocol"
import { inbox, isSessionId, present, record, recordsOf, type InboxMessage } from "./brain"

const SUBAGENT_TITLES = new Set(["Running start_subagent", "Run start_subagent?", "Running invoke_subagent", "Run invoke_subagent?", "Run invoke_subagent"])
const SWARM_TITLES = new Set(["Running swarm", "Run swarm?", "Run swarm"]), STOPPED_STATES = new Set(["KILLED", "STOPPED"])
const UUID_OR_ID_KEY = /^(?:conversationId|conversation_id|subagentId|subagent_id)$/
// On a forced stop or restart, agy 1.5.24 stops every subagent, leaves each record alive, and the child never reports.
const ALL_STOPPED = "[Notice] All your subagents and background tasks have been stopped"

export interface ChildSnapshot { readonly id: string; readonly description: string; readonly type?: string; readonly status: "running" | "completed" | "stopped"; readonly endedAt?: number; readonly summary?: string }
export interface ChildLaunch { readonly description?: string; readonly type?: string; readonly prompt?: string; readonly ids: readonly string[] }
export interface ChildTranscriptState extends JsonlCursor { seq: number }

function childCall(call: ToolCall): { readonly tool: "subagent" } | { readonly tool: "swarm"; readonly action?: string } | undefined {
  if (call.kind && call.kind !== "other") return undefined
  const meta = (call._meta ?? {}) as { is_mcp_tool_call?: unknown; antigravity?: { swarm?: { tool?: unknown; action?: unknown } | null } | null }
  if (meta.is_mcp_tool_call === true) return undefined
  const swarm = meta.antigravity?.swarm, kind = typeof swarm?.tool === "string" ? swarm.tool : SWARM_TITLES.has(call.title?.trim() ?? "") ? "swarm" : undefined
  if (kind === undefined) return SUBAGENT_TITLES.has(call.title ?? "") ? { tool: "subagent" } : undefined
  if (kind !== "swarm") return undefined
  const action = trimString(swarm?.action) ?? stringField(call.rawInput, "action")
  return { tool: kind, ...(action ? { action } : {}) }
}
export const startsChildren = (call: ToolCall) => { const c = childCall(call); return c?.tool === "subagent" || c?.action?.toLowerCase() === "add" }
const argument = (raw: unknown, key: string) => { const v = stringField(raw, key); if (!v?.startsWith('"')) return v; const p = parseJson(v); return p === undefined ? v : trimString(p) }

const SWARM_ACTIONS: Record<string, (i: Record<string, unknown>, n: string) => string> = {
  add: (i, n) => { const k = Math.max(Array.isArray(i.tasks) ? i.tasks.length : 0, typeof i.n === "number" && Number.isFinite(i.n) ? Math.trunc(i.n) : 0); return k > 1 ? (n ? `Add ${k} swarm workers (@${n}-1..${k})` : `Add ${k} swarm workers`) : n ? `Add swarm worker @${n}` : "Add swarm worker" },
  kill: (_, n) => (n ? `Stop swarm worker @${n}` : "Stop swarm worker"), status: () => "Check swarm status", models: () => "List swarm models",
  model: (i, n) => { const m = stringField(i, "model"); return n && m ? `Switch @${n} model to ${m}` : n ? `Switch swarm model for @${n}` : m ? `Switch swarm model to ${m}` : "Switch swarm model" },
  title: (i) => { const t = stringField(i, "title"); return t ? `Set swarm title "${t}"` : "Set swarm title" },
  channel: (i) => { const op = stringField(i, "op"), ch = stringField(i, "channel")?.replace(/^#/, ""); return op && ch ? `Swarm channel ${op} #${ch}` : op ? `Swarm channel ${op}` : "Manage swarm channels" },
  join: (i) => { const s = stringField(i, "swarm"); return s ? `Join swarm ${s}` : "Join swarm" },
}
export function childCallTitle(call: ToolCall): string | undefined {
  const child = childCall(call)
  if (child?.tool === "subagent") { const p = argument(call.rawInput, "Prompt"), named = argument(call.rawInput, "Role") ?? (p ? firstLine(p) : undefined); return named ? `Started a subagent: ${named}` : "Started a subagent" }
  if (!child || !SWARM_TITLES.has(call.title?.trim() ?? "")) return undefined
  const input = isRecord(call.rawInput) ? call.rawInput : {}, name = stringField(input, "name")?.replace(/^@/, "") ?? ""
  return SWARM_ACTIONS[child.action?.toLowerCase() ?? ""]?.(input, name) ?? "Run swarm"
}

const TRANSCRIPT_TOOLS = new Map<string, { readonly name: string; readonly kind: StepKind; readonly verb: string; readonly argKeys: readonly string[] }>((
  [
    [["read_file", "view_file"], "Read", "read", "Read", ["AbsolutePath", "Path", "path"]],
    [["run_command", "execute_command"], "Bash", "command", "", ["CommandLine", "command"]],
    [["write_to_file", "replace_file_content", "multi_replace_file_content", "edit_file"], "Edit", "edit", "Edited", ["TargetFile", "Path", "path"]],
    [["grep_search", "find_by_name", "list_dir", "codebase_search"], "Search", "search", "Searched", ["Query", "Pattern", "SearchPath", "SearchDirectory", "DirectoryPath", "Path", "path", "query", "pattern"]],
    [["read_url_content", "search_web"], "Fetch", "web", "Fetched", ["Url", "url", "query", "Query"]],
  ] as const
).flatMap(([names, name, kind, verb, argKeys]) => names.map((k) => [k, { name, kind, verb, argKeys }] as const)))

function collectIds(value: unknown, ids: Set<string>, depth = 0) {
  if (!value || depth > 4) return
  if (typeof value === "string") { const t = value.trim(); if (t.startsWith("{") || t.startsWith("[")) collectIds(parseJson(t), ids, depth + 1) }
  else if (Array.isArray(value)) for (const e of value) collectIds(e, ids, depth + 1)
  else if (isRecord(value)) for (const [k, v] of Object.entries(value)) {
    const id = UUID_OR_ID_KEY.test(k) ? trimString(v) : undefined
    if (id && isSessionId(id)) ids.add(id)
    else if (typeof v === "object" && v !== null) collectIds(v, ids, depth + 1)
  }
}

export function extractChildLaunch(call: ToolCall): ChildLaunch | undefined {
  const child = childCall(call)
  if (!child || (child.tool === "swarm" && child.action?.toLowerCase() !== "add")) return undefined
  const ids = new Set<string>(), rawName = stringField(call.rawInput, "name")
  collectIds(call.rawOutput, ids)
  for (const e of call.content ?? []) if (e.type === "content" && e.content.type === "text") collectIds(e.content.text, ids)
  const description = child.tool === "subagent" ? argument(call.rawInput, "Role") : rawName ? `@${rawName.replace(/^@/, "")}` : undefined
  const type = child.tool === "subagent" ? argument(call.rawInput, "TypeName") : "swarm", prompt = argument(call.rawInput, "Prompt") ?? argument(call.rawInput, "brief")
  return { ...(description ? { description } : {}), ...(type ? { type } : {}), ...(prompt ? { prompt } : {}), ids: [...ids] }
}

export function readChildTranscript(childId: string, state: ChildTranscriptState): { readonly items: ThreadItem[]; readonly model?: string } {
  const records = recordsOf(childId), file = records && join(records, "logs", "transcript.jsonl")
  if (!file || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return { items: [] }
  const items: ThreadItem[] = []
  let model: string | undefined
  for (const line of readNewJsonlLines(file, state)) {
    const entry = parseJson<{ model?: unknown; thinking?: unknown; content?: unknown; tool_calls?: unknown }>(line.trim())
    if (!isRecord(entry)) continue
    model = trimString(entry.model) ?? model
    if (trimString(entry.thinking)) items.push(thought(`${childId}:th:${++state.seq}`, entry.thinking as string))
    if (Array.isArray(entry.tool_calls)) for (const rawCall of entry.tool_calls) {
      const rawName = stringField(rawCall, "name")
      if (!rawName) continue
      const spec = TRANSCRIPT_TOOLS.get(rawName), id = `${childId}:tl:${++state.seq}`
      if (spec) {
        const arg = spec.argKeys.map((k) => argument((rawCall as { args?: unknown }).args, k)).find((v) => v !== undefined) ?? ""
        items.push(tool({ type: "tool", id, name: spec.name, summary: arg }, spec.kind, spec.kind === "command" ? commandLabel(arg || spec.name, undefined) : `${spec.verb} ${arg}`.trim()))
      } else items.push(tool({ type: "tool", id, name: rawName, summary: "" }, "other", rawName))
    }
    const content = trimString(entry.content)
    if (content) items.push({ type: "text", id: `${childId}:tx:${++state.seq}`, text: content, done: true })
  }
  return { items, ...(model ? { model } : {}) }
}

const timeOf = (m: InboxMessage, missing: number) => { const t = typeof m.timestamp === "string" ? Date.parse(m.timestamp) : NaN; return Number.isNaN(t) ? missing : t }

export function readChildren(sessionId: string): ChildSnapshot[] | undefined {
  const records = recordsOf(sessionId)
  if (!records) return undefined
  try {
    const roster = swarmRoster(join(records, "swarm", "members.json")), subDir = join(records, "subagents")
    const names = present(subDir) ? readdirSync(subDir).flatMap((n) => (n.endsWith(".json") && isSessionId(n.slice(0, -5)) ? [n.slice(0, -5)] : [])) : []
    if (!roster || names.length > 64) return undefined
    const children = names.filter((c) => !roster.has(c)).sort(), snapshots: ChildSnapshot[] = [...roster.values()].map((m) => ({ ...m, type: "swarm" }))
    if (!children.length) return snapshots
    const messages = inbox(records)
    if (!messages) return undefined
    const reported = new Map<string, { readonly time: number; readonly status: "completed" | "stopped"; readonly summary?: string }>()
    const take = (k: string, r: { readonly time: number; readonly status: "completed" | "stopped"; readonly summary?: string }) => { const prev = reported.get(k); if (!prev || r.time >= prev.time) reported.set(k, r) }
    for (const m of messages) {
      if (m.sender === "system" && typeof m.content === "string" && m.content.startsWith(ALL_STOPPED)) { take("*", { time: timeOf(m, Infinity), status: "stopped" }); continue }
      const child = m.sender === "system" ? m.sourceMetadata?.conversationId : m.sender
      if (typeof child !== "string") continue
      const summary = m.sender !== "system" && trimString(m.content) ? firstLine(m.content as string) : undefined
      take(child, { time: timeOf(m, Infinity), status: "completed", ...(summary ? { summary } : {}) })
    }
    for (const child of children) {
      const state = record(join(records, "subagents", `${child}.json`)) as { conversationId?: unknown; state?: unknown; subagentDescriptor?: { typeName?: unknown; role?: unknown } } | undefined
      const type = trimString(state?.subagentDescriptor?.typeName), base = { id: child, description: trimString(state?.subagentDescriptor?.role) ?? type ?? "Subagent", ...(type ? { type } : {}) }
      if (state?.state === "SUBAGENT_STATE_KILLED" && (state.conversationId === undefined || state.conversationId === child)) { snapshots.push({ ...base, status: "stopped" }); continue }
      const direct = reported.get(child), all = reported.get("*"), latest = direct && all ? (direct.time >= all.time ? direct : all) : direct ?? all
      const childRecords = latest ? recordsOf(child) : undefined, sent = childRecords ? inbox(childRecords) : undefined
      if (!latest || sent?.some((m) => m.sender === sessionId && timeOf(m, -Infinity) > latest.time)) snapshots.push({ ...base, status: "running" })
      else snapshots.push({ ...base, status: latest.status, ...(Number.isFinite(latest.time) ? { endedAt: latest.time } : {}), ...(latest.summary ? { summary: latest.summary } : {}) })
    }
    return snapshots
  } catch { return undefined }
}
export const childrenAtWork = (sessionId: string): boolean => readChildren(sessionId)?.some((c) => c.status === "running") ?? false

function swarmRoster(path: string): Map<string, Omit<ChildSnapshot, "type">> | undefined {
  if (!present(path)) return new Map()
  const members = (record(path) as { members?: unknown } | undefined)?.members
  if (!isRecord(members)) return undefined
  const roster = new Map<string, Omit<ChildSnapshot, "type">>()
  for (const [key, m] of Object.entries(members)) {
    if (!isRecord(m) || typeof m.conversation_id !== "string" || !isSessionId(m.conversation_id) || m.role === "coordinator") continue
    const stopped = m.killed === true || STOPPED_STATES.has(String(m.desired_state)) || STOPPED_STATES.has(String(m.phase))
    roster.set(m.conversation_id, { id: m.conversation_id, description: `@${key.replace(/^@/, "")}`, status: stopped ? "stopped" : m.wake_mode === "mentions" || m.wake_mode === "anything" ? "completed" : "running" })
  }
  return roster
}

interface RecordedLaunch extends ChildLaunch { readonly startedAt: number }
export class AntigravitySubagents {
  private readonly tracker: SubagentTracker; private readonly launches = new Map<string, RecordedLaunch>()
  private readonly pending = new Map<string, RecordedLaunch>(); private readonly transcripts = new Map<string, ChildTranscriptState>()
  private timer?: ReturnType<typeof setInterval>; private sessionId?: string
  constructor(emit: Emit, private readonly readChildrenFn: (id: string) => readonly ChildSnapshot[] | undefined, private readonly readTranscriptFn: (id: string, state: ChildTranscriptState) => { readonly items: readonly ThreadItem[]; readonly model?: string }, private readonly pollMs = 2_000) { this.tracker = new SubagentTracker(emit) }
  get running() { return this.tracker.running }

  onToolCall(call: ToolCall, sessionId: string, now = Date.now()) {
    const launch = extractChildLaunch(call)
    if (!launch) return
    const queued = this.pending.get(call.toolCallId)
    const merge = (prior?: RecordedLaunch): RecordedLaunch => ({ description: launch.description ?? prior?.description, type: launch.type ?? prior?.type, prompt: launch.prompt ?? prior?.prompt, ids: launch.ids, startedAt: prior?.startedAt ?? now })
    if (launch.ids.length > 0) {
      this.pending.delete(call.toolCallId)
      for (const id of launch.ids) {
        const m = merge(this.launches.get(id) ?? queued); this.launches.set(id, m)
        if (!this.tracker.has(id)) this.tracker.open(id, { description: m.description ?? "Subagent", type: m.type, background: true, prompt: m.prompt, startedAt: m.startedAt })
        else this.tracker.update(id, { ...(m.description ? { description: m.description } : {}), ...(m.type ? { type: m.type } : {}), ...(m.prompt ? { prompt: m.prompt } : {}) })
      }
    } else this.pending.set(call.toolCallId, merge(queued))
    this.sync(sessionId, now)
  }

  sync(sessionId: string, now = Date.now()) {
    this.sessionId = sessionId
    for (const snap of this.readChildrenFn(sessionId) ?? []) {
      const tracked = this.tracker.get(snap.id)
      if (!tracked) {
        const l = this.claimLaunch(snap)
        this.tracker.open(snap.id, { description: snap.description || l?.description || "Subagent", type: snap.type ?? l?.type, background: true, prompt: l?.prompt, startedAt: l?.startedAt ?? now })
      } else if (snap.status === "running" && tracked.status !== "running") this.tracker.reopen(snap.id, { description: snap.description, ...(snap.type ? { type: snap.type } : {}) })
      const cursor = this.transcripts.get(snap.id) ?? this.transcripts.set(snap.id, { offset: 0, seq: 0 }).get(snap.id)!
      const delta = this.readTranscriptFn(snap.id, cursor)
      if (delta.model && delta.model !== this.tracker.get(snap.id)?.model) this.tracker.update(snap.id, { model: delta.model })
      if (delta.items.length > 0) this.tracker.addItems(snap.id, delta.items, true)
      if (snap.status !== "running" && this.tracker.get(snap.id)?.status === "running") this.tracker.end(snap.id, snap.status, snap.endedAt ?? now, { ...(snap.summary !== undefined ? { summary: snap.summary } : {}) })
    }
    if (!this.tracker.running || !this.sessionId) { clearInterval(this.timer); this.timer = undefined }
    else if (!this.timer) { this.timer = setInterval(() => { if (this.sessionId) this.sync(this.sessionId) }, this.pollMs); this.timer.unref?.() }
  }

  stopRunning(now = Date.now()) { clearInterval(this.timer); this.timer = this.sessionId = undefined; this.pending.clear(); this.launches.clear(); this.transcripts.clear(); this.tracker.stopRunning(now) }

  private claimLaunch(snap: ChildSnapshot): RecordedLaunch | undefined {
    const known = this.launches.get(snap.id)
    if (known || !this.pending.size) return known
    const entries = [...this.pending.entries()], [callId, picked] = entries.find(([, e]) => (!e.description || e.description === snap.description) && (!e.type || e.type === snap.type)) ?? entries[0]!
    this.pending.delete(callId); this.launches.set(snap.id, picked); return picked
  }
}
