import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import type { ThreadEvent, ThreadItem } from "@comet/protocol"
import { NULL_PRESENTER, type CometToolPresenter } from "../../engine/driver"
import { SubagentTracker } from "../../engine/subagents"
import { ThreadMapper } from "./thread"

/** Claude Code's task type for a subagent. Its other tasks, such as background shells, are not agents. */
const AGENT_TASK = "local_agent"
export const isSubagentTask = (taskType: string | undefined) => taskType === AGENT_TASK

/** How Claude Code tags the messages of a `context: fork` skill's subagent, after the skill's name, after T3 Code. */
const FORKED_SKILL = "forked-command-"

/**
 * `runId` is Claude Code's id for the subagent's latest run. A resumed subagent gets a new one. `call` is the tool call
 * that started that run, which a forked skill has none of. `nested` marks a subagent that another subagent started.
 */
type TaskMeta = { runId?: string; call?: string; nested: boolean; mapper: ThreadMapper }

/**
 * The subagents a session's turns start. Claude Code reports each one as a task, and forwards its
 * messages tagged with the tool call that started or resumed it. Both become one Subagent via Engine's SubagentTracker.
 */
export class Subagents {
  private readonly tracker: SubagentTracker
  private readonly meta = new Map<string, TaskMeta>()
  private readonly taskByTool = new Map<string, string>()

  constructor(
    private readonly dir: string,
    emit: (event: ThreadEvent) => void,
    private readonly presenter: CometToolPresenter = NULL_PRESENTER,
  ) {
    this.tracker = new SubagentTracker(emit)
  }

  handle(message: SDKMessage, now = Date.now()) {
    if (message.type === "system") return this.handleTask(message, now)
    if ((message.type === "assistant" || message.type === "user") && message.parent_tool_use_id) {
      const taskId = this.taskByTool.get(message.parent_tool_use_id)
      const tracked = taskId ? this.meta.get(taskId) : undefined
      if (!taskId || !tracked) return
      const added: ThreadItem[] = []
      const removed: string[] = []
      // The subagent's own mapper reads its messages as a thread of their own.
      for (const event of tracked.mapper.map({ ...message, parent_tool_use_id: null } as SDKMessage, now)) {
        if (event.kind === "item") added.push(event.item)
        if (event.kind === "items.remove") removed.push(...event.ids)
      }
      if (removed.length) this.tracker.removeItems(taskId, removed)
      if (added.length) this.tracker.addItems(taskId, added)
    }
  }

  private handleTask(message: Extract<SDKMessage, { type: "system" }>, now: number) {
    if (message.subtype === "task_started") {
      const forked = forkedSkillTool(message)
      // Claude Code marks a forked skill as housekeeping, but it does the work the user asked the skill for.
      if (!isSubagentTask(message.task_type) || (message.ambient && !forked)) return
      const tool = message.tool_use_id ?? forked
      if (tool) this.taskByTool.set(tool, message.task_id)
      const known = this.meta.get(message.task_id)
      // Claude Code resumes a subagent with a new task_started under the same task id, from a new tool call.
      // The subagent keeps its steps, its prompt, its start and its last summary, and runs again.
      if (known) {
        known.runId = message.run_id
        known.call = message.tool_use_id
        this.tracker.reopen(message.task_id, {
          description: message.description,
          ...(message.subagent_type ? { type: message.subagent_type } : {}),
          background: !!message.is_backgrounded,
        })
        return
      }
      const nested = (message.spawn_depth ?? 1) > 1
      this.meta.set(message.task_id, { runId: message.run_id, call: message.tool_use_id, nested, mapper: new ThreadMapper(this.dir, this.presenter) })
      this.tracker.open(message.task_id, {
        description: message.description,
        ...(message.subagent_type ? { type: message.subagent_type } : {}),
        background: !!message.is_backgrounded,
        startedAt: now,
        ...(message.prompt ? { prompt: message.prompt } : {}),
      })
      return
    }
    const tracked = "task_id" in message ? this.meta.get(message.task_id as string) : undefined
    if (!tracked || isLate(tracked, message)) return
    if (message.subtype === "task_progress") {
      return this.tracker.update(message.task_id, { toolUses: message.usage.tool_uses, ...(message.summary ? { summary: message.summary } : {}) })
    }
    if (message.subtype === "task_updated") {
      const status = message.patch.status
      const ended = status === "completed" || status === "failed" || status === "killed"
      const patch = {
        ...(message.patch.description ? { description: message.patch.description } : {}),
        ...(message.patch.is_backgrounded !== undefined ? { background: message.patch.is_backgrounded } : {}),
      }
      if (status === "running") return this.tracker.reopen(message.task_id, patch)
      if (ended) {
        return this.tracker.update(message.task_id, {
          status: status === "killed" ? "stopped" : status,
          endedAt: message.patch.end_time ?? now,
          ...patch,
        })
      }
      return this.tracker.update(message.task_id, patch)
    }
    if (message.subtype === "task_notification") {
      return this.tracker.end(message.task_id, message.status, now, {
        ...(message.summary ? { summary: message.summary } : {}),
        ...(message.usage ? { toolUses: message.usage.tool_uses } : {}),
      })
    }
  }

  /** Whether a subagent still runs, such as one in the background after its turn ended. */
  get running() {
    return this.tracker.running
  }

  /**
   * The tool calls of the running subagents the turn itself started in the foreground, after T3 Code. Each holds
   * a steer back until it ends, unless Claude Code moves it to the background. A nested one blocks its parent, not the turn.
   */
  get foregroundCalls() {
    return [...this.meta.entries()].flatMap(([id, { call, nested }]) => {
      const subagent = this.tracker.get(id)
      return subagent?.status === "running" && !subagent.background && !nested && call ? [call] : []
    })
  }

  /**
   * Ends the subagents still running as stopped, after T3 Code, once Claude Code's process is gone. They
   * end with it and never report it. The next process starts subagents of its own.
   */
  stopRunning(now = Date.now()) {
    this.tracker.stopRunning(now)
    this.meta.clear()
    this.taskByTool.clear()
  }
}

/**
 * The tool call id a `context: fork` skill's messages carry, after T3 Code. Its task names no tool call, and
 * is described by the skill's command, such as `/review`. A skill a subagent forks belongs to that subagent.
 */
function forkedSkillTool(message: Extract<SDKMessage, { type: "system"; subtype: "task_started" }>): string | undefined {
  const skill = message.description.trim()
  const forked = !message.tool_use_id && isSubagentTask(message.task_type) && (message.spawn_depth ?? 1) <= 1 && skill.length > 1 && skill.startsWith("/")
  return forked ? `${FORKED_SKILL}${skill.slice(1)}` : undefined
}

/**
 * Whether a task frame comes from a run before the latest. Claude Code's run ids of one task sort in the
 * order the runs opened. So a late end of the first run does not end the resumed one.
 */
function isLate(tracked: TaskMeta, message: object) {
  const runId = "run_id" in message ? (message.run_id as string | undefined) : undefined
  return !!runId && !!tracked.runId && runId < tracked.runId
}
