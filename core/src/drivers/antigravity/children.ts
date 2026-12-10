import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs"
import { join } from "node:path"
import type { StepKind, ThreadItem } from "@comet/protocol"
import { commandLabel, thought, tool } from "../../engine/steps"
import type { ToolCall } from "./protocol"
import { stringField } from "./tools"
import { inbox, isSessionId, parsed, present, record, recordsOf, type InboxMessage } from "./brain"

/** The titles of the calls that start a subagent, as T3 Code found them. agy 1.5 runs one it approved itself as "Run invoke_subagent". */
const SUBAGENT_TITLES = new Set(["Running start_subagent", "Run start_subagent?", "Running invoke_subagent", "Run invoke_subagent?", "Run invoke_subagent"])
/** The titles of a `swarm` call from a release that did not mark it in `_meta`, as T3 Code found them. */
const SWARM_TITLES = new Set(["Running swarm", "Run swarm?", "Run swarm"])
/** The most subagents Comet reads the records of, as T3 Code bounds them. */
const MAX_CHILDREN = 64
/** A subagent's state once it was killed, which only rewrites its record. */
const KILLED = "SUBAGENT_STATE_KILLED"
/**
 * How the runtime's notice starts when it stopped every subagent, such as on a forced stop or a restart, as agy
 * 1.5.24 writes it. It leaves each child's record alive, and the child never reports.
 */
const ALL_STOPPED = "[Notice] All your subagents and background tasks have been stopped"

/** What agy adds of its own to a call. */
interface CallMeta {
  readonly is_mcp_tool_call?: unknown
  readonly antigravity?: { readonly swarm?: { readonly tool?: unknown; readonly action?: unknown } | null } | null
}

/** One of agy's own calls that manage subagents: one that starts a subagent, or a `swarm` call and its action. */
type ChildCall = { readonly tool: "subagent" } | { readonly tool: "swarm"; readonly action?: string }

/**
 * Which of agy's own calls that manage subagents a call is, after T3 Code's `classifyAntigravitySubagentToolCall`:
 * an `invoke_subagent` or `start_subagent` call, or a `swarm` call. A tool of the same name on an MCP server is
 * not agy's.
 */
function childCall(call: ToolCall): ChildCall | undefined {
  if (call.kind && call.kind !== "other") return undefined
  const meta = (call._meta ?? {}) as CallMeta
  if (meta.is_mcp_tool_call === true) return undefined
  const swarm = meta.antigravity?.swarm
  const tool = typeof swarm?.tool === "string" ? swarm.tool : SWARM_TITLES.has(call.title?.trim() ?? "") ? "swarm" : undefined
  if (tool === undefined) return SUBAGENT_TITLES.has(call.title ?? "") ? { tool: "subagent" } : undefined
  if (tool !== "swarm") return undefined
  const action = (typeof swarm?.action === "string" && swarm.action.trim()) || stringField(call.rawInput, "action")
  return { tool, ...(action ? { action } : {}) }
}

/** Whether a call starts subagents of agy's own: one that starts a subagent, or a `swarm` call that adds workers. */
export function startsChildren(call: ToolCall): boolean {
  const child = childCall(call)
  return child?.tool === "subagent" || child?.action?.toLowerCase() === "add"
}

/**
 * The title the thread shows for a call that starts a subagent or runs `swarm`, in place of agy's title, which
 * only names the tool. Undefined for any other call, and for a `swarm` call agy already gave a title of its own.
 */
export function childCallTitle(call: ToolCall): string | undefined {
  const child = childCall(call)
  if (child?.tool === "subagent") {
    const named = argument(call.rawInput, "Role") ?? argument(call.rawInput, "Prompt")?.split("\n")[0]?.trim()
    return named ? `${SUBAGENT_STARTED}: ${named}` : SUBAGENT_STARTED
  }
  if (child && SWARM_TITLES.has(call.title?.trim() ?? "")) return swarmTitle(child.action, call.rawInput)
  return undefined
}

/** How the thread names a call that starts a subagent. */
const SUBAGENT_STARTED = "Started a subagent"

/** A string argument of a call. agy's transcript keeps each one as JSON text, so a quoted one is read as JSON. */
function argument(raw: unknown, key: string): string | undefined {
  const value = stringField(raw, key)
  if (!value?.startsWith('"')) return value
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === "string" && parsed.trim() ? parsed.trim() : undefined
  } catch {
    return value
  }
}

/** The title of a `swarm` call, by its action, from T3 Code's `formatSwarmToolPresentation` (MIT). */
function swarmTitle(action: string | undefined, raw: unknown): string {
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const name = stringField(input, "name")?.replace(/^@/, "") ?? ""
  switch (action?.toLowerCase()) {
    case "add": {
      const tasks = Array.isArray(input.tasks) ? input.tasks.length : 0
      const n = typeof input.n === "number" && Number.isFinite(input.n) ? Math.trunc(input.n) : 0
      const count = Math.max(tasks, n)
      if (count > 1) return name ? `Add ${count} swarm workers (@${name}-1..${count})` : `Add ${count} swarm workers`
      return name ? `Add swarm worker @${name}` : "Add swarm worker"
    }
    case "kill":
      return name ? `Stop swarm worker @${name}` : "Stop swarm worker"
    case "status":
      return "Check swarm status"
    case "models":
      return "List swarm models"
    case "model": {
      const model = stringField(input, "model")
      if (name && model) return `Switch @${name} model to ${model}`
      if (name) return `Switch swarm model for @${name}`
      return model ? `Switch swarm model to ${model}` : "Switch swarm model"
    }
    case "title": {
      const title = stringField(input, "title")
      return title ? `Set swarm title "${title}"` : "Set swarm title"
    }
    case "channel": {
      const op = stringField(input, "op")
      const channel = stringField(input, "channel")?.replace(/^#/, "")
      if (op && channel) return `Swarm channel ${op} #${channel}`
      return op ? `Swarm channel ${op}` : "Manage swarm channels"
    }
    case "join": {
      const swarm = stringField(input, "swarm")
      return swarm ? `Join swarm ${swarm}` : "Join swarm"
    }
    default:
      return "Run swarm"
  }
}

/** Snapshot of one native Antigravity subagent or swarm worker derived from `.system_generated` records. */
export interface ChildSnapshot {
  readonly id: string
  readonly description: string
  readonly type?: string
  readonly status: "running" | "completed" | "stopped"
  readonly endedAt?: number
  readonly summary?: string
}

/** Launch metadata extracted from an Antigravity `invoke_subagent`, `start_subagent`, or `swarm` add tool call. */
export interface ChildLaunch {
  readonly description?: string
  readonly type?: string
  readonly prompt?: string
  readonly ids: readonly string[]
}

/** Incremental reader cursor for one child's `.system_generated/logs/transcript.jsonl`. */
export interface ChildTranscriptState {
  offset: number
  seq: number
}

interface ChildReport {
  readonly time: number
  readonly status: "completed" | "stopped"
  readonly summary?: string
}

interface SwarmMemberEntry {
  readonly id: string
  readonly description: string
  readonly status: "running" | "completed" | "stopped"
}

const TRANSCRIPT_TOOL_KINDS: Readonly<Record<string, { readonly name: string; readonly kind: StepKind; readonly verb: string; readonly argKeys: readonly string[] }>> = {
  read_file: { name: "Read", kind: "read", verb: "Read", argKeys: ["Path", "path", "AbsolutePath"] },
  view_file: { name: "Read", kind: "read", verb: "Read", argKeys: ["AbsolutePath", "Path", "path"] },
  run_command: { name: "Bash", kind: "command", verb: "", argKeys: ["CommandLine", "command"] },
  execute_command: { name: "Bash", kind: "command", verb: "", argKeys: ["CommandLine", "command"] },
  write_to_file: { name: "Edit", kind: "edit", verb: "Edited", argKeys: ["TargetFile", "Path", "path"] },
  replace_file_content: { name: "Edit", kind: "edit", verb: "Edited", argKeys: ["TargetFile", "Path", "path"] },
  multi_replace_file_content: { name: "Edit", kind: "edit", verb: "Edited", argKeys: ["TargetFile", "Path", "path"] },
  edit_file: { name: "Edit", kind: "edit", verb: "Edited", argKeys: ["Path", "path"] },
  grep_search: { name: "Search", kind: "search", verb: "Searched", argKeys: ["Query", "SearchPath", "Pattern", "query"] },
  find_by_name: { name: "Search", kind: "search", verb: "Searched", argKeys: ["Pattern", "SearchDirectory", "pattern"] },
  list_dir: { name: "Search", kind: "search", verb: "Searched", argKeys: ["DirectoryPath", "Path", "path"] },
  codebase_search: { name: "Search", kind: "search", verb: "Searched", argKeys: ["Query", "query"] },
  read_url_content: { name: "Fetch", kind: "web", verb: "Fetched", argKeys: ["Url", "url"] },
  search_web: { name: "Fetch", kind: "web", verb: "Fetched", argKeys: ["query", "Query"] },
}

const UUID_OR_ID_KEY = /^(?:conversationId|conversation_id|subagentId|subagent_id)$/

function collectConversationIds(value: unknown, ids: Set<string>, depth = 0) {
  if (!value || depth > 4) return
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) collectConversationIds(parsed(trimmed), ids, depth + 1)
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectConversationIds(entry, ids, depth + 1)
    return
  }
  if (typeof value !== "object") return
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (UUID_OR_ID_KEY.test(key) && typeof entry === "string" && isSessionId(entry.trim())) {
      ids.add(entry.trim())
    } else if (typeof entry === "object" && entry !== null) {
      collectConversationIds(entry, ids, depth + 1)
    }
  }
}

/** Extracts launch metadata and created child conversation IDs from an Antigravity subagent or swarm call. */
export function extractChildLaunch(call: ToolCall): ChildLaunch | undefined {
  const child = childCall(call)
  if (!child || (child.tool === "swarm" && child.action?.toLowerCase() !== "add")) return undefined
  const ids = new Set<string>()
  collectConversationIds(call.rawOutput, ids)
  for (const entry of call.content ?? []) {
    if (entry.type === "content" && entry.content.type === "text") collectConversationIds(entry.content.text, ids)
  }
  const description =
    child.tool === "subagent"
      ? argument(call.rawInput, "Role")
      : stringField(call.rawInput, "name")
        ? `@${stringField(call.rawInput, "name")!.replace(/^@/, "")}`
        : undefined
  const type = child.tool === "subagent" ? argument(call.rawInput, "TypeName") : "swarm"
  const prompt = argument(call.rawInput, "Prompt") ?? argument(call.rawInput, "brief")
  return {
    ...(description ? { description } : {}),
    ...(type ? { type } : {}),
    ...(prompt ? { prompt } : {}),
    ids: [...ids],
  }
}

/** Incrementally parses newly appended lines of a child subagent's `transcript.jsonl`. */
export function readChildTranscript(childId: string, state: ChildTranscriptState): { readonly items: ThreadItem[]; readonly model?: string } {
  const records = recordsOf(childId)
  if (!records) return { items: [] }
  const file = join(records, "logs", "transcript.jsonl")
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size <= state.offset) return { items: [] }
  const fd = openSync(file, "r")
  let text = ""
  try {
    const fileSize = fstatSync(fd).size
    if (fileSize <= state.offset) return { items: [] }
    const buf = Buffer.alloc(fileSize - state.offset)
    const read = readSync(fd, buf, 0, buf.length, state.offset)
    const slice = buf.subarray(0, read)
    const lastNewline = slice.lastIndexOf(0x0a)
    if (lastNewline < 0) return { items: [] }
    const complete = slice.subarray(0, lastNewline + 1)
    state.offset += complete.length
    text = complete.toString("utf8")
  } finally {
    closeSync(fd)
  }
  const items: ThreadItem[] = []
  let model: string | undefined
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const entry = parsed(trimmed) as { model?: unknown; thinking?: unknown; content?: unknown; tool_calls?: unknown } | undefined
    if (!entry || typeof entry !== "object") continue
    if (typeof entry.model === "string" && entry.model.trim()) model = entry.model.trim()
    if (typeof entry.thinking === "string" && entry.thinking.trim()) {
      items.push(thought(`${childId}:th:${++state.seq}`, entry.thinking))
    }
    if (Array.isArray(entry.tool_calls)) {
      for (const rawCall of entry.tool_calls as Array<{ name?: unknown; args?: unknown } | null>) {
        if (!rawCall || typeof rawCall.name !== "string" || !rawCall.name.trim()) continue
        const rawName = rawCall.name.trim()
        const spec = TRANSCRIPT_TOOL_KINDS[rawName]
        const id = `${childId}:tl:${++state.seq}`
        if (spec) {
          const arg = spec.argKeys.map((key) => argument(rawCall.args, key)).find((value) => value !== undefined) ?? ""
          const label = spec.kind === "command" ? commandLabel(arg || spec.name, undefined) : `${spec.verb} ${arg}`.trim()
          items.push(tool({ type: "tool", id, name: spec.name, summary: arg }, spec.kind, label))
        } else {
          items.push(tool({ type: "tool", id, name: rawName, summary: "" }, "other", rawName))
        }
      }
    }
    if (typeof entry.content === "string" && entry.content.trim()) {
      items.push({ type: "text", id: `${childId}:tx:${++state.seq}`, text: entry.content.trim(), done: true })
    }
  }
  return { items, ...(model ? { model } : {}) }
}

/**
 * Reads snapshots of all native subagents and swarm workers started in `sessionId`.
 * Returns `undefined` when records are unreadable or malformed so callers do not drop or wait on corrupt state.
 */
export function readChildren(sessionId: string): ChildSnapshot[] | undefined {
  const records = recordsOf(sessionId)
  if (!records) return undefined
  try {
    const roster = swarmRoster(join(records, "swarm", "members.json"))
    if (!roster) return undefined
    const children = detachedChildren(join(records, "subagents"))?.filter((child) => !roster.has(child))
    if (!children) return undefined
    const snapshots: ChildSnapshot[] = [...roster.values()].map((member) => ({
      id: member.id,
      description: member.description,
      type: "swarm",
      status: member.status,
    }))
    if (!children.length) return snapshots
    const messages = inbox(records)
    if (!messages) return undefined
    const reported = lastReports(messages)
    children.sort()
    for (const child of children) snapshots.push(childSnapshot(records, sessionId, child, reported))
    return snapshots
  } catch {
    return undefined
  }
}

/**
 * Whether a subagent agy started in a session still works, after T3 Code's `readAntigravityChildrenAtWork`. agy
 * 1.5 says nothing over ACP when one ends. A swarm worker works as the swarm's roster says. Any other child works
 * until its message, or the runtime's notice that it went idle, is in the parent's inbox, or its record says
 * it was killed. The runtime's notice that it stopped every subagent counts as a report from each. A child works
 * again once the parent writes to it after its report. Anything it cannot read, or in a shape it does not know,
 * means no work.
 */
export function childrenAtWork(sessionId: string): boolean {
  return readChildren(sessionId)?.some((child) => child.status === "running") ?? false
}

/** Reads the current status, label, endedAt, and summary for one detached child subagent. */
function childSnapshot(records: string, parent: string, child: string, reported: ReadonlyMap<string, ChildReport>): ChildSnapshot {
  const state = record(join(records, "subagents", `${child}.json`)) as {
    conversationId?: unknown
    state?: unknown
    subagentDescriptor?: { typeName?: unknown; role?: unknown }
  } | undefined
  const type = typeof state?.subagentDescriptor?.typeName === "string" && state.subagentDescriptor.typeName.trim() ? state.subagentDescriptor.typeName.trim() : undefined
  const description = typeof state?.subagentDescriptor?.role === "string" && state.subagentDescriptor.role.trim() ? state.subagentDescriptor.role.trim() : type ?? "Subagent"
  if (state?.state === KILLED && (state.conversationId === undefined || state.conversationId === child)) {
    return { id: child, description, ...(type ? { type } : {}), status: "stopped" }
  }
  const direct = reported.get(child)
  const all = reported.get(ALL)
  const latest = direct && all ? (direct.time >= all.time ? direct : all) : direct ?? all
  if (!latest) return { id: child, description, ...(type ? { type } : {}), status: "running" }
  const childRecords = recordsOf(child)
  const sent = childRecords ? inbox(childRecords) : undefined
  if (sent?.some((message) => message.sender === parent && timeOf(message, Number.NEGATIVE_INFINITY) > latest.time)) {
    return { id: child, description, ...(type ? { type } : {}), status: "running" }
  }
  return {
    id: child,
    description,
    ...(type ? { type } : {}),
    status: latest.status,
    ...(Number.isFinite(latest.time) ? { endedAt: latest.time } : {}),
    ...(latest.summary ? { summary: latest.summary } : {}),
  }
}

/** The children agy recorded in a session. None when it recorded none. Undefined when there are more than Comet reads. */
function detachedChildren(folder: string): string[] | undefined {
  if (!present(folder)) return []
  const children = readdirSync(folder).flatMap((name) => (name.endsWith(".json") && isSessionId(name.slice(0, -5)) ? [name.slice(0, -5)] : []))
  return children.length > MAX_CHILDREN ? undefined : children
}

/** A swarm worker's entry in the roster. */
interface Member {
  readonly conversation_id?: unknown
  readonly role?: unknown
  readonly killed?: unknown
  readonly desired_state?: unknown
  readonly phase?: unknown
  readonly wake_mode?: unknown
}

/**
 * Each swarm worker's state in the roster, as T3 Code reads the roster. A worker that was killed
 * or stopped shows `stopped`; one parked until a message wakes it shows `completed`. None when the session
 * has no swarm. Undefined when the roster is in a shape it does not know.
 */
function swarmRoster(path: string): Map<string, SwarmMemberEntry> | undefined {
  if (!present(path)) return new Map()
  const members = (record(path) as { members?: unknown } | undefined)?.members
  if (!members || typeof members !== "object") return undefined
  const roster = new Map<string, SwarmMemberEntry>()
  for (const [key, member] of Object.entries(members) as Array<[string, Member | null]>) {
    if (!member || typeof member.conversation_id !== "string" || !isSessionId(member.conversation_id) || member.role === "coordinator") continue
    const killed = member.killed === true || member.desired_state === "KILLED" || member.phase === "KILLED"
    const stopped = member.desired_state === "STOPPED" || member.phase === "STOPPED"
    const parked = member.wake_mode === "mentions" || member.wake_mode === "anything"
    roster.set(member.conversation_id, {
      id: member.conversation_id,
      description: `@${key.replace(/^@/, "")}`,
      status: killed || stopped ? "stopped" : parked ? "completed" : "running",
    })
  }
  return roster
}

const firstLine = (content: unknown): string | undefined => {
  if (typeof content !== "string") return undefined
  for (const line of content.split("\n")) {
    const trimmed = line.trim()
    if (trimmed) return trimmed
  }
  return undefined
}

/** When each child last reported to the parent, by its id, and when every child was stopped, as `ALL`. A report with no time counts as the latest. */
function lastReports(messages: readonly InboxMessage[]): Map<string, ChildReport> {
  const reported = new Map<string, ChildReport>()
  const take = (key: string, report: ChildReport) => {
    const prev = reported.get(key)
    if (!prev || report.time >= prev.time) reported.set(key, report)
  }
  for (const message of messages) {
    if (message.sender === "system" && typeof message.content === "string" && message.content.startsWith(ALL_STOPPED)) {
      take(ALL, { time: timeOf(message, Number.POSITIVE_INFINITY), status: "stopped" })
      continue
    }
    // A child that ends its turn without a message is reported by the runtime, which names it only in the metadata.
    const child = message.sender === "system" ? message.sourceMetadata?.conversationId : message.sender
    if (typeof child !== "string") continue
    const summary = message.sender === "system" ? undefined : firstLine(message.content)
    take(child, { time: timeOf(message, Number.POSITIVE_INFINITY), status: "completed", ...(summary ? { summary } : {}) })
  }
  return reported
}

/** The key of the time every child was stopped. No subagent has this id, since it is not a session id. */
const ALL = "*"

const timeOf = (message: InboxMessage, missing: number) => {
  const time = typeof message.timestamp === "string" ? Date.parse(message.timestamp) : Number.NaN
  return Number.isNaN(time) ? missing : time
}
