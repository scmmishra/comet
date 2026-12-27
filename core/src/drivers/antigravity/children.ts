import { lstatSync, readdirSync } from "node:fs"
import { lstat, readdir } from "node:fs/promises"
import { join } from "node:path"
import type { StepKind, ThreadItem } from "@comet/protocol"
import type { Emit } from "../../engine/driver"
import { commandLabel, cutOutput, editStep, thought, tool, unfinishedResult } from "../../engine/steps"
import { SubagentTracker } from "../../engine/subagents"
import { parseJson, readNewJsonlLines, readNewJsonlLinesAsync, type JsonlCursor } from "../../platform/data-files"
import { firstLine, isRecord, stringField, trimString } from "../../platform/text"
import type { ToolCall } from "./protocol"
import { inbox, inboxAsync, isSessionId, PLANNER_RESPONSE, present, record, recordAsync, recordsOf, type InboxMessage } from "./brain"

const SUBAGENT_TITLES = new Set(["Running start_subagent", "Run start_subagent?", "Running invoke_subagent", "Run invoke_subagent?", "Run invoke_subagent"])
const SWARM_TITLES = new Set(["Running swarm", "Run swarm?", "Run swarm"]), STOPPED_STATES = new Set(["KILLED", "STOPPED"])
const UUID_OR_ID_KEY = /^(?:conversationId|conversation_id|subagentId|subagent_id)$/
// On a forced stop or restart, agy 1.5.24 stops every subagent, leaves each record alive, and the child never reports.
const ALL_STOPPED = "[Notice] All your subagents and background tasks have been stopped"

export interface ChildSnapshot { readonly id: string; readonly description: string; readonly type?: string; readonly status: "running" | "completed" | "stopped"; readonly endedAt?: number; readonly summary?: string }
export interface ChildLaunch { readonly description?: string; readonly type?: string; readonly prompt?: string; readonly ids: readonly string[] }
/** A call in a subagent's transcript that has no result yet. One in the background has the task agy names when it finishes. */
interface OpenCall { readonly id: string; readonly name: string; readonly args: unknown; readonly task?: string; readonly startedAt?: number }
export interface ChildTranscriptState extends JsonlCursor { seq: number; waiting: OpenCall[]; running: OpenCall[] }
export const newTranscript = (): ChildTranscriptState => ({ offset: 0, seq: 0, waiting: [], running: [] })
export interface ChildTranscriptDelta { readonly items: readonly ThreadItem[]; readonly model?: string }
export type MaybePromise<T> = T | Promise<T>
const isPromise = <T>(v: MaybePromise<T>): v is Promise<T> => typeof v === "object" && v !== null && "then" in v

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
export const argument = (raw: unknown, key: string) => { const v = stringField(raw, key); if (!v?.startsWith('"')) return v; const p = parseJson(v); return p === undefined ? v : trimString(p) }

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

type StepResult = Extract<ThreadItem, { type: "tool" }>["result"]
const NO_RECORD: StepResult = { output: "", isError: false }
const NOT_RESULTS = new Set([PLANNER_RESPONSE, "SYSTEM_MESSAGE", "USER_INPUT", "CHECKPOINT", "ERROR_MESSAGE"])
const STILL_RUNS = new Set(["RUNNING", "PENDING", "IN_PROGRESS"]), FAILED = new Set(["ERROR", "FAILED", "CANCELED", "CANCELLED"])
const TIMES = /^(?:(?:Created|Completed) At: .*\n?)+/

export function exitCodeIn(output: string): number | undefined {
  const m = /^Command exited with code (-?\d+)\.$/m.exec(output)
  return m ? Number(m[1]) : undefined
}

function stepItem({ id, name, args }: OpenCall, result?: StepResult): ThreadItem {
  const spec = TRANSCRIPT_TOOLS.get(name), done = result ? { result } : {}
  if (!spec) return tool({ type: "tool", id, name, summary: "", ...done }, "other", name)
  const arg = spec.argKeys.map((k) => argument(args, k)).find((v) => v !== undefined) ?? "", step = { type: "tool" as const, id, name: spec.name, summary: arg, ...done }
  if (spec.kind === "edit") return editStep(step, "edit", arg)
  return tool(step, spec.kind, spec.kind === "command" ? commandLabel(arg || spec.name, result) : `${spec.verb} ${arg}`.trim())
}
const resultOf = ({ name }: OpenCall, output: string, failed = false): StepResult =>
  ({ output: cutOutput(output), isError: failed || (TRANSCRIPT_TOOLS.get(name)?.kind === "command" && (exitCodeIn(output) ?? 0) !== 0) })

/** Ends the calls a subagent left open as it goes on or ends. It may leave a command running in the background, which has a task. */
function endCalls(state: ChildTranscriptState, stopped: boolean): ThreadItem[] {
  const left = stopped ? [] : state.running.filter((c) => c.task !== undefined), over = [...state.waiting, ...state.running.filter((c) => !left.includes(c))]
  state.waiting = []; state.running = left
  return over.map((call) => stepItem(call, stopped ? unfinishedResult("stopped") : NO_RECORD))
}

// agy writes a line for each result, in the order of the calls, before the subagent goes on.
function takeResult(state: ChildTranscriptState, entry: Record<string, unknown>): ThreadItem[] {
  const status = stringField(entry, "status")?.toUpperCase() ?? "", failed = FAILED.has(status), call = state.waiting.shift()
  if (!call) return []
  const content = stringField(entry, "content")?.replace(TIMES, "").trim(), error = stringField(entry, "error"), output = (failed ? error ?? content : content ?? error) ?? ""
  if (!STILL_RUNS.has(status)) return [...(call.name === "manage_task" ? endTask(state, /^Task "([^"]+)" cancelled\.$/.exec(output)?.[1], () => unfinishedResult("stopped")) : []), stepItem(call, resultOf(call, output, failed))]
  const task = /^Tool is running as a background task with task id: (\S+)$/m.exec(output)?.[1]
  state.running.push({ ...call, startedAt: Date.parse(stringField(entry, "created_at") ?? ""), ...(task ? { task } : {}) })
  return []
}
// agy never rewrites the line of a command it put in the background. The task itself tells the subagent that it finished.
function takeFinishedTask(state: ChildTranscriptState, message: string): ThreadItem[] {
  const [, task, output = ""] = /\bsender=(\S+) [^\n]*?\bcontent=Task id "\1" finished with result:([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/.exec(message) ?? []
  return endTask(state, task, (call) => resultOf(call, output.trim()))
}
function endTask(state: ChildTranscriptState, task: string | undefined, result: (call: OpenCall) => StepResult): ThreadItem[] {
  const call = task === undefined ? undefined : state.running.find((c) => c.task === task)
  if (!call) return []
  state.running = state.running.filter((c) => c !== call)
  return [stepItem(call, result(call))]
}

function parseChildTranscriptLines(childId: string, state: ChildTranscriptState, lines: readonly string[]): { readonly items: ThreadItem[]; readonly model?: string } {
  const items: ThreadItem[] = []
  let model: string | undefined
  for (const line of lines) {
    const entry = parseJson<Record<string, unknown>>(line.trim())
    if (!isRecord(entry)) continue
    const type = stringField(entry, "type") ?? "", content = stringField(entry, "content")
    if (type === "SYSTEM_MESSAGE") items.push(...takeFinishedTask(state, content ?? ""))
    if (type === "ERROR_MESSAGE") { const message = stringField(entry, "error") ?? content; if (message) items.push({ type: "error", id: `${childId}:er:${++state.seq}`, message }) }
    if (!NOT_RESULTS.has(type)) items.push(...takeResult(state, entry))
    if (type !== PLANNER_RESPONSE) continue
    items.push(...endCalls(state, false))
    model = trimString(entry.model) ?? model
    if (trimString(entry.thinking)) items.push(thought(`${childId}:th:${++state.seq}`, entry.thinking as string))
    if (Array.isArray(entry.tool_calls)) for (const rawCall of entry.tool_calls) {
      const name = stringField(rawCall, "name")
      if (!name) continue
      const call: OpenCall = { id: `${childId}:tl:${++state.seq}`, name, args: (rawCall as { args?: unknown }).args }
      state.waiting.push(call); items.push(stepItem(call))
    }
    if (content) items.push({ type: "text", id: `${childId}:tx:${++state.seq}`, text: content, done: true })
  }
  return { items, ...(model ? { model } : {}) }
}

export function readChildTranscript(childId: string, state: ChildTranscriptState): { readonly items: ThreadItem[]; readonly model?: string } {
  const records = recordsOf(childId), file = records && join(records, "logs", "transcript.jsonl")
  if (!file || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return { items: [] }
  return parseChildTranscriptLines(childId, state, readNewJsonlLines(file, state))
}

export async function readChildTranscriptAsync(childId: string, state: ChildTranscriptState): Promise<{ readonly items: ThreadItem[]; readonly model?: string }> {
  const records = recordsOf(childId), file = records && join(records, "logs", "transcript.jsonl")
  if (!file) return { items: [] }
  const lines = await readNewJsonlLinesAsync(file, state)
  return lines.length ? parseChildTranscriptLines(childId, state, lines) : { items: [] }
}

const timeOf = (m: InboxMessage, missing: number) => { const t = typeof m.timestamp === "string" ? Date.parse(m.timestamp) : NaN; return Number.isNaN(t) ? missing : t }
type ReportedOutcome = { readonly time: number; readonly status: "completed" | "stopped"; readonly summary?: string }
type ChildStateRecord = { conversationId?: unknown; state?: unknown; subagentDescriptor?: { typeName?: unknown; role?: unknown } }

const childNames = (entries: readonly string[]) => entries.flatMap((n) => (n.endsWith(".json") && isSessionId(n.slice(0, -5)) ? [n.slice(0, -5)] : []))

function parseSwarmRoster(raw: object | undefined): Map<string, Omit<ChildSnapshot, "type">> | undefined {
  const members = (raw as { members?: unknown } | undefined)?.members
  if (!isRecord(members)) return undefined
  const roster = new Map<string, Omit<ChildSnapshot, "type">>()
  for (const [key, m] of Object.entries(members)) {
    if (!isRecord(m) || typeof m.conversation_id !== "string" || !isSessionId(m.conversation_id) || m.role === "coordinator") continue
    const stopped = m.killed === true || STOPPED_STATES.has(String(m.desired_state)) || STOPPED_STATES.has(String(m.phase))
    roster.set(m.conversation_id, { id: m.conversation_id, description: `@${key.replace(/^@/, "")}`, status: stopped ? "stopped" : m.wake_mode === "mentions" || m.wake_mode === "anything" ? "completed" : "running" })
  }
  return roster
}

function summarizeInbox(messages: readonly InboxMessage[]) {
  const reported = new Map<string, ReportedOutcome>()
  const take = (k: string, r: ReportedOutcome) => { const prev = reported.get(k); if (!prev || r.time >= prev.time) reported.set(k, r) }
  for (const m of messages) {
    if (m.sender === "system" && typeof m.content === "string" && m.content.startsWith(ALL_STOPPED)) { take("*", { time: timeOf(m, Infinity), status: "stopped" }); continue }
    const child = m.sender === "system" ? m.sourceMetadata?.conversationId : m.sender
    if (typeof child !== "string") continue
    const summary = m.sender !== "system" && trimString(m.content) ? firstLine(m.content as string) : undefined
    take(child, { time: timeOf(m, Infinity), status: "completed", ...(summary ? { summary } : {}) })
  }
  return reported
}

function latestOutcome(child: string, reported: ReadonlyMap<string, ReportedOutcome>): ReportedOutcome | undefined {
  const direct = reported.get(child), all = reported.get("*")
  return direct && all ? (direct.time >= all.time ? direct : all) : direct ?? all
}

function resolveChildSnapshot(child: string, state: ChildStateRecord | undefined, latest: ReportedOutcome | undefined, sessionId: string, sent: readonly InboxMessage[] | undefined): ChildSnapshot {
  const type = trimString(state?.subagentDescriptor?.typeName), base = { id: child, description: trimString(state?.subagentDescriptor?.role) ?? type ?? "Subagent", ...(type ? { type } : {}) }
  if (state?.state === "SUBAGENT_STATE_KILLED" && (state.conversationId === undefined || state.conversationId === child)) return { ...base, status: "stopped" }
  if (!latest || sent?.some((m) => m.sender === sessionId && timeOf(m, -Infinity) > latest.time)) return { ...base, status: "running" }
  return { ...base, status: latest.status, ...(Number.isFinite(latest.time) ? { endedAt: latest.time } : {}), ...(latest.summary ? { summary: latest.summary } : {}) }
}

export function readChildren(sessionId: string): ChildSnapshot[] | undefined {
  const records = recordsOf(sessionId)
  if (!records) return undefined
  try {
    const rosterPath = join(records, "swarm", "members.json"), roster = present(rosterPath) ? parseSwarmRoster(record(rosterPath)) : new Map()
    const subDir = join(records, "subagents"), names = present(subDir) ? childNames(readdirSync(subDir)) : []
    if (!roster) return undefined
    const children = names.filter((c) => !roster.has(c)).sort(), snapshots: ChildSnapshot[] = [...roster.values()].map((m) => ({ ...m, type: "swarm" }))
    if (!children.length) return snapshots
    const messages = inbox(records)
    if (!messages) return undefined
    const reported = summarizeInbox(messages)
    for (const child of children) {
      const state = record(join(records, "subagents", `${child}.json`)) as ChildStateRecord | undefined
      const latest = latestOutcome(child, reported), childRecords = latest ? recordsOf(child) : undefined
      snapshots.push(resolveChildSnapshot(child, state, latest, sessionId, childRecords ? inbox(childRecords) : undefined))
    }
    return snapshots
  } catch { return undefined }
}

export async function readChildrenAsync(sessionId: string): Promise<ChildSnapshot[] | undefined> {
  const records = recordsOf(sessionId)
  if (!records) return undefined
  try {
    const rosterPath = join(records, "swarm", "members.json")
    const hasRoster = await lstat(rosterPath).then(() => true, () => false)
    const roster = hasRoster ? parseSwarmRoster(await recordAsync(rosterPath)) : new Map()
    if (!roster) return undefined
    const subDir = join(records, "subagents")
    const entries = await readdir(subDir).catch(() => undefined)
    const children = (entries ? childNames(entries) : []).filter((c) => !roster.has(c)).sort()
    const snapshots: ChildSnapshot[] = [...roster.values()].map((m) => ({ ...m, type: "swarm" }))
    if (!children.length) return snapshots
    const messages = await inboxAsync(records)
    if (!messages) return undefined
    const reported = summarizeInbox(messages)
    for (const child of children) {
      const state = (await recordAsync(join(records, "subagents", `${child}.json`))) as ChildStateRecord | undefined
      const latest = latestOutcome(child, reported), childRecords = latest ? recordsOf(child) : undefined
      snapshots.push(resolveChildSnapshot(child, state, latest, sessionId, childRecords ? await inboxAsync(childRecords) : undefined))
    }
    return snapshots
  } catch { return undefined }
}
export const childrenAtWork = (sessionId: string): boolean => readChildren(sessionId)?.some((c) => c.status === "running") ?? false

interface RecordedLaunch extends ChildLaunch { readonly startedAt: number }
export class AntigravitySubagents {
  private readonly tracker: SubagentTracker; private readonly launches = new Map<string, RecordedLaunch>()
  private readonly pending = new Map<string, RecordedLaunch>(); private readonly transcripts = new Map<string, ChildTranscriptState>()
  private timer?: ReturnType<typeof setInterval>; private sessionId?: string; private syncGen = 0; private syncing = false
  processStartedAt = 0
  private queuedSync?: { readonly sessionId: string; readonly now: number }
  constructor(
    emit: Emit,
    private readonly readChildrenFn: (id: string) => MaybePromise<readonly ChildSnapshot[] | undefined>,
    private readonly readTranscriptFn: (id: string, state: ChildTranscriptState) => MaybePromise<ChildTranscriptDelta>,
    private readonly pollMs = 2_000,
  ) { this.tracker = new SubagentTracker(emit) }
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
    if (this.syncing) { this.queuedSync = { sessionId, now }; return }
    const gen = this.syncGen, fetched = this.readChildrenFn(sessionId)
    if (isPromise(fetched)) {
      this.syncing = true
      void this.syncAsync(gen, sessionId, fetched, now)
      return
    }
    this.syncSnapshots(gen, sessionId, fetched ?? [], now)
  }

  private endAsyncSync(gen: number) {
    if (gen !== this.syncGen) return
    this.syncing = false
    const next = this.queuedSync
    this.queuedSync = undefined
    if (next && this.sessionId === next.sessionId) this.sync(next.sessionId, next.now)
  }

  private async syncAsync(gen: number, _sessionId: string, pendingSnaps: Promise<readonly ChildSnapshot[] | undefined>, now: number) {
    try {
      const snaps = (await pendingSnaps) ?? []
      if (gen !== this.syncGen) return
      for (const snap of snaps) {
        if (gen !== this.syncGen) return
        const cursor = this.prepareSnap(snap, now)
        if (!cursor) continue
        const delta = await this.readTranscriptFn(snap.id, cursor)
        if (gen !== this.syncGen) return
        this.applySnap(snap, delta, now)
      }
      this.updateTimer()
    } catch {} finally {
      this.endAsyncSync(gen)
    }
  }

  private syncSnapshots(gen: number, sessionId: string, snaps: readonly ChildSnapshot[], now: number) {
    for (let i = 0; i < snaps.length; i++) {
      const snap = snaps[i]!, cursor = this.prepareSnap(snap, now)
      if (!cursor) continue
      const delta = this.readTranscriptFn(snap.id, cursor)
      if (isPromise(delta)) {
        this.syncing = true
        void this.finishAsync(gen, sessionId, snaps, i, snap, delta, now)
        return
      }
      this.applySnap(snap, delta, now)
    }
    this.updateTimer()
  }

  private async finishAsync(
    gen: number, _sessionId: string, snaps: readonly ChildSnapshot[], index: number,
    snap: ChildSnapshot, firstDelta: Promise<ChildTranscriptDelta>, now: number,
  ) {
    try {
      const delta = await firstDelta
      if (gen !== this.syncGen) return
      this.applySnap(snap, delta, now)
      for (let i = index + 1; i < snaps.length; i++) {
        if (gen !== this.syncGen) return
        const next = snaps[i]!, cursor = this.prepareSnap(next, now)
        if (!cursor) continue
        const nextDelta = await this.readTranscriptFn(next.id, cursor)
        if (gen !== this.syncGen) return
        this.applySnap(next, nextDelta, now)
      }
      this.updateTimer()
    } catch {} finally {
      this.endAsyncSync(gen)
    }
  }

  private prepareSnap(snap: ChildSnapshot, now: number): ChildTranscriptState | undefined {
    const tracked = this.tracker.get(snap.id)
    if (!tracked) {
      const l = this.claimLaunch(snap)
      this.tracker.open(snap.id, { description: snap.description || l?.description || "Subagent", type: snap.type ?? l?.type, background: true, prompt: l?.prompt, startedAt: l?.startedAt ?? now })
    } else if (snap.status === "running" && tracked.status !== "running") {
      this.tracker.reopen(snap.id, { description: snap.description, ...(snap.type ? { type: snap.type } : {}) })
    }
    // Skip re-reading transcripts for already-settled subagents.
    if (tracked && tracked.status !== "running" && snap.status !== "running" && !this.transcripts.get(snap.id)?.running.length) return undefined
    return this.transcripts.get(snap.id) ?? this.transcripts.set(snap.id, newTranscript()).get(snap.id)!
  }

  private applySnap(snap: ChildSnapshot, delta: ChildTranscriptDelta, now: number) {
    if (delta.model && delta.model !== this.tracker.get(snap.id)?.model) this.tracker.update(snap.id, { model: delta.model })
    this.tracker.addItems(snap.id, [...delta.items, ...this.endLost(snap.id)], true)
    if (snap.status === "running") return
    const ends = this.tracker.get(snap.id)?.status === "running"
    if (ends || snap.status === "stopped") this.endCalls(snap.id, snap.status === "stopped")
    if (ends) this.tracker.end(snap.id, snap.status, snap.endedAt ?? now, { ...(snap.summary !== undefined ? { summary: snap.summary } : {}) })
  }

  /** Whether a transcript says that a command still runs. */
  get commandsRun() { return [...this.transcripts.values()].some((s) => s.running.length > 0) }
  /** Whether a subagent wrote anything since the last look. One that reported goes on when its command ends. */
  async worked(): Promise<boolean> {
    // The poll reads these transcripts now.
    if (this.syncing) return true
    let worked = false
    for (const [id, state] of this.transcripts) {
      const { items } = await this.readTranscriptFn(id, state)
      this.tracker.addItems(id, items, true)
      worked ||= items.length > 0
    }
    this.updateTimer()
    return worked
  }

  private endCalls(id: string, stopped: boolean) { const state = this.transcripts.get(id); if (state) this.tracker.addItems(id, endCalls(state, stopped), true) }

  /** Ends the commands that an earlier process ran. They ended with it, and no one wrote that down. */
  private endLost(id: string): ThreadItem[] {
    const state = this.transcripts.get(id), lost = state?.running.filter((c) => c.startedAt! < this.processStartedAt) ?? []
    if (lost.length) state!.running = state!.running.filter((c) => !lost.includes(c))
    return lost.map((call) => stepItem(call, unfinishedResult("stopped")))
  }

  private updateTimer() {
    if (!(this.tracker.running || this.commandsRun) || !this.sessionId) { clearInterval(this.timer); this.timer = undefined }
    else if (!this.timer) { this.timer = setInterval(() => { if (this.sessionId) this.sync(this.sessionId) }, this.pollMs); this.timer.unref?.() }
  }

  stopRunning(now = Date.now()) {
    for (const id of this.transcripts.keys()) this.endCalls(id, true)
    this.syncGen++; this.syncing = false; this.queuedSync = undefined; clearInterval(this.timer); this.timer = this.sessionId = undefined; this.pending.clear(); this.launches.clear(); this.transcripts.clear(); this.tracker.stopRunning(now)
  }

  private claimLaunch(snap: ChildSnapshot): RecordedLaunch | undefined {
    const known = this.launches.get(snap.id)
    if (known || !this.pending.size) return known
    const entries = [...this.pending.entries()], [callId, picked] = entries.find(([, e]) => (!e.description || e.description === snap.description) && (!e.type || e.type === snap.type)) ?? entries[0]!
    this.pending.delete(callId); this.launches.set(snap.id, picked); return picked
  }
}
