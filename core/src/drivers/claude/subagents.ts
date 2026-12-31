import type { SDKBackgroundTasksChangedMessage, SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import type { BackgroundTask, ThreadEvent, ThreadItem } from "@comet/protocol"
import { NULL_PRESENTER, type CallMeta, type CometToolPresenter } from "../../engine/driver"
import { SubagentTracker } from "../../engine/subagents"
import { firstLine } from "../../platform/text"
import { ownedBySubagent, ThreadMapper } from "./thread"

export const WAKE_LIMIT_MS = 10_000, REPORT_STATE = { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1" }
export const isSubagentTask = (taskType: string | undefined) => taskType === "local_agent"
const commandsIn = (message: SDKBackgroundTasksChangedMessage) => message.tasks.filter((t) => !t.ambient && !isSubagentTask(t.task_type))
/** Claude Code sends the id of the call with each call of an MCP tool. Its documentation does not name this key. */
const CALL_ID = "claudecode/toolUseId"
type TaskMeta = { runId?: string; call?: string; nested: boolean; mapper: ThreadMapper }

export class Subagents {
  private readonly tracker: SubagentTracker
  private readonly meta = new Map<string, TaskMeta>()
  private readonly taskByTool = new Map<string, string>()
  // Each entry waits for the call that the hook ran before, and `callerOf` takes it out.
  private readonly callers = new Map<string, string>()
  constructor(private readonly dir: string, emit: (event: ThreadEvent) => void, private readonly presenter: CometToolPresenter = NULL_PRESENTER) { this.tracker = new SubagentTracker(emit) }

  handle(message: SDKMessage, now = Date.now()) {
    if (message.type === "system") return this.handleTask(message, now)
    if ((message.type !== "assistant" && message.type !== "user") || !message.parent_tool_use_id) return
    const taskId = this.taskByTool.get(message.parent_tool_use_id), tracked = taskId ? this.meta.get(taskId) : undefined
    if (!taskId || !tracked) return
    const added: ThreadItem[] = [], removed: string[] = []
    for (const e of tracked.mapper.map({ ...message, parent_tool_use_id: null } as SDKMessage, now)) { if (e.kind === "item") added.push(e.item); if (e.kind === "items.remove") removed.push(...e.ids) }
    if (removed.length) this.tracker.removeItems(taskId, removed)
    if (added.length) this.tracker.addItems(taskId, added)
  }
  private handleTask(message: Extract<SDKMessage, { type: "system" }>, now: number) {
    if (message.subtype === "task_started") {
      const skill = message.description.trim()
      const forked = !message.tool_use_id && isSubagentTask(message.task_type) && (message.spawn_depth ?? 1) <= 1 && skill.length > 1 && skill.startsWith("/") ? `forked-command-${skill.slice(1)}` : undefined
      if (!isSubagentTask(message.task_type) || (message.ambient && !forked)) return
      const tool = message.tool_use_id ?? forked; if (tool) this.taskByTool.set(tool, message.task_id)
      const common = { description: message.description, ...(message.subagent_type ? { type: message.subagent_type } : {}), background: !!message.is_backgrounded }
      const known = this.meta.get(message.task_id)
      if (known) { known.runId = message.run_id; known.call = message.tool_use_id; return this.tracker.reopen(message.task_id, common) }
      this.meta.set(message.task_id, { runId: message.run_id, call: message.tool_use_id, nested: (message.spawn_depth ?? 1) > 1, mapper: new ThreadMapper(this.dir, this.presenter) })
      return this.tracker.open(message.task_id, { ...common, startedAt: now, ...(message.prompt ? { prompt: message.prompt } : {}) })
    }
    const tracked = "task_id" in message ? this.meta.get(message.task_id as string) : undefined
    const runId = "run_id" in message ? (message.run_id as string | undefined) : undefined
    if (!tracked || (runId && tracked.runId && runId < tracked.runId)) return
    if (message.subtype === "task_progress") return this.tracker.update(message.task_id, { toolUses: message.usage.tool_uses, ...(message.summary ? { summary: message.summary } : {}) })
    if (message.subtype === "task_updated") {
      const { status, description, is_backgrounded: background, end_time } = message.patch
      const patch = { ...(description ? { description } : {}), ...(background !== undefined ? { background } : {}) }
      if (status === "running") return this.tracker.reopen(message.task_id, patch)
      return this.tracker.update(message.task_id, status === "completed" || status === "failed" || status === "killed" ? { status: status === "killed" ? "stopped" : status, endedAt: end_time ?? now, ...patch } : patch)
    }
    if (message.subtype === "task_notification") return this.tracker.end(message.task_id, message.status, now, { ...(message.summary ? { summary: message.summary } : {}), ...(message.usage ? { toolUses: message.usage.tool_uses } : {}) })
  }
  calls(callId: string, subagentId: string) { this.callers.set(callId, subagentId) }
  callerOf(meta: CallMeta): string | undefined {
    const id = String(meta[CALL_ID]), caller = this.callers.get(id)
    this.callers.delete(id)
    return caller
  }
  get running() { return this.tracker.running }
  get foregroundCalls() { return [...this.meta.entries()].flatMap(([id, { call, nested }]) => { const s = this.tracker.get(id); return s?.status === "running" && !s.background && !nested && call ? [call] : [] }) }
  // Subagents end with Claude Code's process and never report it.
  stopRunning(now = Date.now()) { this.tracker.stopRunning(now); this.meta.clear(); this.taskByTool.clear(); this.callers.clear() }
}

export class BackgroundTasks {
  private tasks: BackgroundTask[] = []
  constructor(private readonly emit: (event: ThreadEvent) => void) {}
  get running() { return this.tasks.length > 0 }
  handle(message: SDKMessage, now = Date.now()) {
    if (message.type !== "system" || message.subtype !== "background_tasks_changed") return
    const seen = new Map(this.tasks.map((t) => [t.id, t.startedAt]))
    this.tasks = commandsIn(message).map((t) => ({ id: t.task_id, label: firstLine(t.description), startedAt: seen.get(t.task_id) ?? now }))
    this.emit({ kind: "background", tasks: this.tasks })
  }
  clear() { if (this.tasks.length) { this.tasks = []; this.emit({ kind: "background", tasks: this.tasks }) } }
}

export class OwedTurn {
  // The subagents and commands whose end Claude Code reports to its main agent.
  private readonly tasks = new Set<string>()
  private commands: ReadonlySet<string> = new Set()
  private owed = false
  private waiting?: { readonly promise: Promise<void>; readonly end: () => void }
  constructor(private readonly schema: boolean, private readonly countsCommands: boolean) {}
  handle(message: SDKMessage) {
    if (message.type === "user" && !message.parent_tool_use_id && !this.schema && Array.isArray(message.message.content) && message.message.content.some((b) => b.type === "tool_result")) this.owed = false
    if (message.type !== "system") return
    if (message.subtype === "task_started" && isSubagentTask(message.task_type)) this.tasks.add(message.task_id)
    if (message.subtype === "background_tasks_changed" && this.countsCommands) this.follow(message)
    if (message.subtype === "task_notification" && this.tasks.has(message.task_id) && !ownedBySubagent(message)) this.owed = true
    if (message.subtype === "init") this.waiting?.end()
    if (message.subtype === "session_state_changed" && message.state === "idle") this.settle()
  }
  wait(): Promise<void> | undefined {
    if (!this.owed) return undefined
    if (this.waiting) return this.waiting.promise
    const { promise, resolve } = Promise.withResolvers<void>(), limit = setTimeout(() => this.settle(), WAKE_LIMIT_MS)
    this.waiting = { promise, end: () => { clearTimeout(limit); this.waiting = undefined; resolve() } }
    return promise
  }
  settle() { this.owed = false; this.waiting?.end() }
  /** Forgets the commands, once their process is gone or Comet stopped the work by force. */
  reset() { this.commands = new Set(); this.settle() }
  // Claude Code drops a command from this list just before it reports its end, so the turn is owed from here on.
  private follow(message: SDKBackgroundTasksChangedMessage) {
    const commands = new Set(commandsIn(message).filter((t) => !t.parent_task_id).map((t) => t.task_id))
    if ([...this.commands].some((id) => !commands.has(id))) this.owed = true
    for (const id of commands) this.tasks.add(id)
    this.commands = commands
  }
}
