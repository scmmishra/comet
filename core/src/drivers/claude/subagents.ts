import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import type { ThreadEvent, ThreadItem } from "@comet/protocol"
import { NULL_PRESENTER, type CometToolPresenter } from "../../engine/driver"
import { SubagentTracker } from "../../engine/subagents"
import { ThreadMapper } from "./thread"

const AGENT_TASK = "local_agent"
export const isSubagentTask = (taskType: string | undefined) => taskType === AGENT_TASK

const FORKED_SKILL = "forked-command-"

type TaskMeta = { runId?: string; call?: string; nested: boolean; mapper: ThreadMapper }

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
      if (!isSubagentTask(message.task_type) || (message.ambient && !forked)) return
      const tool = message.tool_use_id ?? forked
      if (tool) this.taskByTool.set(tool, message.task_id)
      const known = this.meta.get(message.task_id)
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

  get running() {
    return this.tracker.running
  }

  get foregroundCalls() {
    return [...this.meta.entries()].flatMap(([id, { call, nested }]) => {
      const subagent = this.tracker.get(id)
      return subagent?.status === "running" && !subagent.background && !nested && call ? [call] : []
    })
  }

  // Subagents end with Claude Code's process and never report it.
  stopRunning(now = Date.now()) {
    this.tracker.stopRunning(now)
    this.meta.clear()
    this.taskByTool.clear()
  }
}

function forkedSkillTool(message: Extract<SDKMessage, { type: "system"; subtype: "task_started" }>): string | undefined {
  const skill = message.description.trim()
  const forked = !message.tool_use_id && isSubagentTask(message.task_type) && (message.spawn_depth ?? 1) <= 1 && skill.length > 1 && skill.startsWith("/")
  return forked ? `${FORKED_SKILL}${skill.slice(1)}` : undefined
}

function isLate(tracked: TaskMeta, message: object) {
  const runId = "run_id" in message ? (message.run_id as string | undefined) : undefined
  return !!runId && !!tracked.runId && runId < tracked.runId
}
