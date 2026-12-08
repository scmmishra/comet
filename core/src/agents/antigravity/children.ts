import { readdirSync } from "node:fs"
import { join } from "node:path"
import type { ToolCall } from "../acp/protocol"
import { inbox, isSessionId, present, record, recordsOf, type InboxMessage } from "./brain"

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

/**
 * Whether a call starts subagents of agy's own, after T3 Code's `classifyAntigravitySubagentToolCall`: an
 * `invoke_subagent` or `start_subagent` call, or a `swarm` call that adds workers. A tool of the same name on an
 * MCP server is not agy's.
 */
export function startsChildren(call: ToolCall): boolean {
  if (call.kind && call.kind !== "other") return false
  const meta = (call._meta ?? {}) as CallMeta
  if (meta.is_mcp_tool_call === true) return false
  const swarm = meta.antigravity?.swarm
  const tool = typeof swarm?.tool === "string" ? swarm.tool : SWARM_TITLES.has(call.title?.trim() ?? "") ? "swarm" : undefined
  if (tool === undefined) return SUBAGENT_TITLES.has(call.title ?? "")
  const input = call.rawInput as { action?: unknown } | null | undefined
  const action = typeof swarm?.action === "string" ? swarm.action : input?.action
  return tool === "swarm" && typeof action === "string" && action.trim().toLowerCase() === "add"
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
  const records = recordsOf(sessionId)
  if (!records) return false
  try {
    const roster = swarmRoster(join(records, "swarm", "members.json"))
    if (!roster) return false
    if ([...roster.values()].some(Boolean)) return true
    const children = detachedChildren(join(records, "subagents"))?.filter((child) => !roster.has(child))
    if (!children?.length) return false
    const messages = inbox(records)
    if (!messages) return false
    const reported = lastReports(messages)
    return children.some((child) => works(records, sessionId, child, reported))
  } catch {
    return false
  }
}

/** Whether one child that is not a swarm worker still works. */
function works(records: string, parent: string, child: string, reported: ReadonlyMap<string, number>): boolean {
  const state = record(join(records, "subagents", `${child}.json`)) as { conversationId?: unknown; state?: unknown } | undefined
  if (state?.state === KILLED && (state.conversationId === undefined || state.conversationId === child)) return false
  const times = [reported.get(child), reported.get(ALL)].filter((time) => time !== undefined)
  if (!times.length) return true
  const report = Math.max(...times)
  const childRecords = recordsOf(child)
  const sent = childRecords ? inbox(childRecords) : undefined
  return !!sent?.some((message) => message.sender === parent && timeOf(message, Number.NEGATIVE_INFINITY) > report)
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
 * Whether each swarm worker works, by its conversation, as T3 Code reads the roster. A worker that was killed
 * or stopped does not, nor one parked until a message wakes it. None when the session has no swarm. Undefined
 * when the roster is in a shape it does not know.
 */
function swarmRoster(path: string): Map<string, boolean> | undefined {
  if (!present(path)) return new Map()
  const members = (record(path) as { members?: unknown } | undefined)?.members
  if (!members || typeof members !== "object") return undefined
  const roster = new Map<string, boolean>()
  for (const member of Object.values(members) as (Member | null)[]) {
    if (!member || typeof member.conversation_id !== "string" || !isSessionId(member.conversation_id) || member.role === "coordinator") continue
    const killed = member.killed === true || member.desired_state === "KILLED" || member.phase === "KILLED"
    const stopped = member.desired_state === "STOPPED" || member.phase === "STOPPED"
    const parked = member.wake_mode === "mentions" || member.wake_mode === "anything"
    roster.set(member.conversation_id, !killed && !stopped && !parked)
  }
  return roster
}

/** When each child last reported to the parent, by its id, and when every child was stopped, as `ALL`. A report with no time counts as the latest. */
function lastReports(messages: readonly InboxMessage[]): Map<string, number> {
  const reported = new Map<string, number>()
  for (const message of messages) {
    if (message.sender === "system" && typeof message.content === "string" && message.content.startsWith(ALL_STOPPED)) {
      reported.set(ALL, Math.max(reported.get(ALL) ?? Number.NEGATIVE_INFINITY, timeOf(message, Number.POSITIVE_INFINITY)))
      continue
    }
    // A child that ends its turn without a message is reported by the runtime, which names it only in the metadata.
    const child = message.sender === "system" ? message.sourceMetadata?.conversationId : message.sender
    if (typeof child !== "string") continue
    reported.set(child, Math.max(reported.get(child) ?? Number.NEGATIVE_INFINITY, timeOf(message, Number.POSITIVE_INFINITY)))
  }
  return reported
}

/** The key of the time every child was stopped. No subagent has this id, since it is not a session id. */
const ALL = "*"

const timeOf = (message: InboxMessage, missing: number) => {
  const time = typeof message.timestamp === "string" ? Date.parse(message.timestamp) : Number.NaN
  return Number.isNaN(time) ? missing : time
}
