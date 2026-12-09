import { isSlashCommand, PERMISSION_MODES, type AgentId, type AgentInfo, type PermissionAnswer, type PermissionMode, type RunSettings, type SubagentMeta, type ThreadEvent, type ThreadItem } from "@comet/protocol"
import type { AgentSession } from "../engine/driver"
import type { Agents } from "../engine/registry"
import { chosenEffort, chosenModel, notReady, startTask, type TaskOutcome } from "../engine/tasks"
import type { ToolResult } from "../engine/mcp/server"
import type { ToolGroup } from "../engine/mcp/tool"
import { DELEGATE, INSTRUCTIONS, LIST_AGENTS, taskWords } from "./tools"

/** A `/` that starts a word that may name a command, after T3 Code. A word that holds a second `/` is a path. */
const COMMAND_SLASH = /(?<=^|\s)\/(?=[^\s/]+(?:\s|$))/gu
/** U+2060, which joins the `/` to its word with no visible change. */
const WORD_JOINER = "\u2060"

/** What Comet reads about the session whose agent hands work off. */
export interface DelegationHost {
  /** The folder the session works in. */
  readonly project: string
  /** How the session's thread runs now. A task runs no broader. */
  settings(): RunSettings
  /** Adds an event to the session's thread. */
  emit(event: ThreadEvent): void
}

/** What one session's agent may hand off: the tools that hand a task off, and the tasks that run for it. */
export interface Handoffs {
  readonly tools: ToolGroup
  /** Answers a task's permission request. Says whether the request was a task's, so the session itself is not asked. */
  answerPermission(requestId: string, answer: PermissionAnswer): boolean
  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined): boolean
  /** The tasks' requests that still wait for the user, to show again when the session's thread comes back into view. */
  pending(): ThreadItem[]
  /** Stops the tasks, as stopping the session's turn does. */
  stop(): void
  /** Stops one task, by the id of the subagent it shows as. Says whether the id was a running task's. */
  stopTask(id: string): boolean
  /** Ends the tasks, once the session has closed. */
  close(): void
}

/** One task running for a session: its own session, and the requests of it that wait for the user. */
interface Child {
  /** The id of the subagent the task shows as. */
  readonly id: string
  readonly session: AgentSession
  readonly requests: Map<string, ThreadItem>
  /** Stops the task, which then ends with what it has said so far. */
  stop(): void
  /** Closes the task at once and settles its completion promise. */
  close(): void
}

/** A session that may hand work off, with the tasks running for it. */
interface Caller {
  readonly host: DelegationHost
  readonly children: Set<Child>
}

/**
 * Work one agent hands another, after T3 Code. A `delegate` call opens a session on the agent it names,
 * in the caller's folder, sends it the task and answers with its final message. The task shows as a subagent of the caller's thread. Its
 * permission requests and questions show in the thread, since only the user can answer them. A task gets
 * no tools of Comet's, so it cannot hand its work on.
 */
export class Delegations {
  constructor(private readonly agents: Pick<Agents, "get" | "all" | "info">) {}

  /** The tools that let a session hand tasks off, and the tasks it hands off. */
  open(host: DelegationHost): Handoffs {
    const caller: Caller = { host, children: new Set() }
    const answer = (requestId: string, give: (session: AgentSession) => void) => {
      const child = [...caller.children].find((found) => found.requests.has(requestId))
      if (child) give(child.session)
      return !!child
    }
    return {
      tools: {
        instructions: INSTRUCTIONS,
        tools: [LIST_AGENTS, DELEGATE],
        call: async (name, input, signal) =>
          name === LIST_AGENTS.name ? { text: JSON.stringify({ agents: this.agents.all().flatMap((agent) => listed(this.agents.info(agent.id))) }, null, 2) } : this.delegate(caller, input, signal),
      },
      answerPermission: (requestId, reply) => answer(requestId, (session) => session.answerPermission(requestId, reply)),
      answerQuestion: (requestId, answers) => answer(requestId, (session) => session.answerQuestion(requestId, answers)),
      pending: () => [...caller.children].flatMap((child) => [...child.requests.values()]),
      stop: () => {
        for (const child of caller.children) child.stop()
      },
      stopTask: (id) => {
        const child = [...caller.children].find((found) => found.id === id)
        child?.stop()
        return !!child
      },
      close: () => {
        for (const child of [...caller.children]) child.close()
        caller.children.clear()
      },
    }
  }

  /** Runs a task on the agent it names and resolves with the agent's final message. */
  private async delegate({ host, children }: Caller, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const task = typeof input.task === "string" ? input.task.trim() : ""
    if (!task) throw new Error("`task` says what the agent should do. It cannot be empty.")
    const info = this.ready(String(input.agent ?? ""))
    const model = chosenModel(info, input.model)
    const effort = chosenEffort(info, model, input.effort)
    const settings: RunSettings = { agent: info.id, model: model.value, ...(effort ? { effort } : {}), permissionMode: narrowed(host.settings().permissionMode, model.permissionModes) }

    let subagent: SubagentMeta = {
      id: `delegated:${crypto.randomUUID()}`,
      description: typeof input.title === "string" && input.title.trim() ? input.title.trim() : taskWords(task),
      agent: info.id,
      model: model.runs ?? model.label,
      status: "running",
      background: false,
      startedAt: Date.now(),
      toolUses: 0,
      prompt: task,
    }
    const show = (change: Partial<SubagentMeta>) => {
      subagent = { ...subagent, ...change }
      host.emit({ kind: "subagent.meta", subagent })
    }
    const seen = new Map<string, ThreadItem>()
    const requests = new Map<string, ThreadItem>()
    const running = startTask(this.agents.get(info.id), host.project, { settings }, inertCommands(task), {
      items: (items) => {
        const nextIds = new Set(items.map((item) => item.id))
        const removed = [...seen.keys()].filter((id) => !nextIds.has(id))
        for (const id of removed) seen.delete(id)
        if (removed.length) host.emit({ kind: "subagent.items.remove", id: subagent.id, ids: removed })
        const changed = items.filter((item) => seen.get(item.id) !== item)
        for (const item of changed) seen.set(item.id, item)
        const toolUses = items.filter((item) => item.type === "tool").length
        subagent = { ...subagent, toolUses }
        if (changed.length) host.emit({ kind: "subagent.items", id: subagent.id, items: changed, toolUses })
      },
      // Only the user can answer a request, so it shows in the caller's thread, and its answer comes back here.
      request: (item) => {
        if (item.answered) requests.delete(item.requestId)
        else requests.set(item.requestId, item)
        host.emit({ kind: "item", item })
      },
    })
    // The task shows once its session opened, so a session that fails to open leaves nothing running in the thread.
    show({})
    const child: Child = { id: subagent.id, session: running.session, requests, stop: running.stop, close: running.close }
    children.add(child)
    // The agent that asked gave up on the call, such as when the user stopped its turn.
    if (signal.aborted) running.stop()
    else signal.addEventListener("abort", running.stop, { once: true })
    let outcome: TaskOutcome
    try {
      outcome = await running.done
    } finally {
      signal.removeEventListener("abort", running.stop)
      children.delete(child)
    }
    const text = taskText(outcome)
    show({ status: outcome.status, endedAt: Date.now(), summary: taskWords(text) })
    return { text, isError: outcome.status !== "completed" }
  }

  /** An agent that can take a task now. One that cannot says why, in words the asking agent can pass on to the user. */
  private ready(id: string): AgentInfo {
    const info = this.agents.info(id as AgentId)
    if (!info) throw new Error(`Comet runs no agent called "${id}". Call list_agents to see the agents it runs.`)
    const reason = notReady(info)
    if (reason) throw new Error(`${reason} The user can set it up in Comet's Settings, under Providers.`)
    return info
  }
}

/** An agent as `list_agents` answers it. An agent Comet has not read yet is left out. */
function listed(info: AgentInfo | undefined) {
  if (!info || info.state === "checking") return []
  const models = info.models.map((model) => ({ model: model.value, name: model.runs ?? model.label, ...(model.efforts.length ? { efforts: model.efforts, ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}) } : {}) }))
  return [{ agent: info.id, name: info.name, ready: info.state === "ready", ...(info.state === "ready" ? { models } : { problem: info.problem ?? info.state }) }]
}

/**
 * A task's text, with each slash command in it kept from running, except one it starts with, which runs on
 * every agent. agy runs a known command found anywhere in a prompt, as T3 Code found in a42329e46, and a
 * task may name a command it does not mean to run.
 */
function inertCommands(task: string): string {
  const lead = isSlashCommand(task) ? /^\s*\S+/.exec(task)![0] : ""
  return lead + task.slice(lead.length).replace(COMMAND_SLASH, `/${WORD_JOINER}`)
}

/**
 * The permission mode a task runs in: the broadest mode its model takes that is no broader than the mode
 * of the thread that started it. A task never gets more than the user gave the thread.
 */
export function narrowed(parent: PermissionMode, modes: readonly PermissionMode[]): PermissionMode {
  const limit = PERMISSION_MODES.indexOf(parent)
  return PERMISSION_MODES.findLast((mode, rank) => rank <= limit && modes.includes(mode)) ?? PERMISSION_MODES[0]
}

/**
 * A task's outcome in words the agent that asked reads: its last text when it finished, else why it did
 * not. A task that failed or was stopped after it answered keeps that answer. A task whose turn stopped
 * after it answered adds the reason, so the agent that asked learns of it.
 */
function taskText(outcome: TaskOutcome): string {
  const report = (end: string) => ("lastAnswer" in outcome && outcome.lastAnswer ? `\n\nIts last report before it ${end}:\n\n${outcome.lastAnswer}` : "")
  if (outcome.status === "failed") return outcome.error ? `The task failed: ${outcome.error}${report("failed")}` : "The task ended without an answer."
  if (outcome.status === "stopped") return `The task was stopped before it finished.${report("was stopped")}`
  return outcome.stopReasons.length ? `${outcome.answer}\n\nIts turn was stopped after this answer:\n\n${outcome.stopReasons.join("\n\n")}` : outcome.answer
}
