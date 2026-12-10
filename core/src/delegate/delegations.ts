import { isSlashCommand, PERMISSION_MODES, type AgentId, type AgentInfo, type PermissionAnswer, type PermissionMode, type RunSettings, type ThreadEvent, type ThreadItem } from "@comet/protocol"
import type { DriverSession } from "../engine/driver"
import type { Agents } from "../engine/registry"
import { SubagentTracker } from "../engine/subagents"
import { chosenEffort, chosenModel, notReady, startTask, type TaskOutcome } from "../engine/tasks"
import type { ToolResult } from "../engine/mcp/server"
import type { ToolGroup } from "../engine/mcp/tool"
import { DELEGATE, INSTRUCTIONS, LIST_AGENTS, taskWords } from "./tools"

const COMMAND_SLASH = /(?<=^|\s)\/(?=[^\s/]+(?:\s|$))/gu
const WORD_JOINER = "\u2060"

export interface DelegationHost {
  readonly project: string
  settings(): RunSettings
  emit(event: ThreadEvent): void
}

export interface Handoffs {
  readonly tools: ToolGroup
  answerPermission(requestId: string, answer: PermissionAnswer): boolean
  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined): boolean
  pending(): ThreadItem[]
  stop(): void
  stopTask(id: string): boolean
  close(): void
}

interface Child {
  readonly id: string
  readonly session: DriverSession
  readonly requests: Map<string, ThreadItem>
  stop(): void
  close(): void
}

interface Caller {
  readonly host: DelegationHost
  readonly children: Set<Child>
}

/** A task gets no Comet tools, so it cannot hand its work on. */
export class Delegations {
  constructor(private readonly agents: Pick<Agents, "get" | "all" | "info">) {}

  open(host: DelegationHost): Handoffs {
    const caller: Caller = { host, children: new Set() }
    const answer = (requestId: string, give: (session: DriverSession) => void) => {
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

  private async delegate({ host, children }: Caller, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const task = typeof input.task === "string" ? input.task.trim() : ""
    if (!task) throw new Error("`task` says what the agent should do. It cannot be empty.")
    const info = this.ready(String(input.agent ?? ""))
    const model = chosenModel(info, input.model)
    const effort = chosenEffort(info, model, input.effort)
    const settings: RunSettings = { agent: info.id, model: model.value, ...(effort ? { effort } : {}), permissionMode: narrowed(host.settings().permissionMode, model.permissionModes) }

    const tracker = new SubagentTracker(host.emit)
    const id = `delegated:${crypto.randomUUID()}`
    const requests = new Map<string, ThreadItem>()
    const driver = this.agents.get(info.id)
    const running = startTask(driver, host.project, { settings }, driver.escapesMidPromptSlashCommands ? inertCommands(task) : task, {
      item: (item) => {
        tracker.addItems(id, [item], true)
      },
      removeItems: (ids) => {
        tracker.removeItems(id, ids)
      },
      request: (item) => {
        if (item.answered) requests.delete(item.requestId)
        else requests.set(item.requestId, item)
        host.emit({ kind: "item", item })
      },
    })
    tracker.open(id, {
      description: typeof input.title === "string" && input.title.trim() ? input.title.trim() : taskWords(task),
      agent: info.id,
      model: model.runs ?? model.label,
      background: false,
      prompt: task,
    })
    const child: Child = { id, session: running.session, requests, stop: running.stop, close: running.close }
    children.add(child)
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
    tracker.end(id, outcome.status, Date.now(), { summary: taskWords(text) })
    return { text, isError: outcome.status !== "completed" }
  }

  private ready(id: string): AgentInfo {
    const info = this.agents.info(id as AgentId)
    if (!info) throw new Error(`Comet runs no agent called "${id}". Call list_agents to see the agents it runs.`)
    const reason = notReady(info)
    if (reason) throw new Error(`${reason} The user can set it up in Comet's Settings, under Providers.`)
    return info
  }
}

function listed(info: AgentInfo | undefined) {
  if (!info || info.state === "checking") return []
  const models = info.models.map((model) => ({ model: model.value, name: model.runs ?? model.label, ...(model.efforts.length ? { efforts: model.efforts, ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}) } : {}) }))
  return [{ agent: info.id, name: info.name, ready: info.state === "ready", ...(info.state === "ready" ? { models } : { problem: info.problem ?? info.state }) }]
}

// agy runs a known slash command found anywhere in a prompt, so a task must not carry one.
function inertCommands(task: string): string {
  const lead = isSlashCommand(task) ? /^\s*\S+/.exec(task)![0] : ""
  return lead + task.slice(lead.length).replace(COMMAND_SLASH, `/${WORD_JOINER}`)
}

/** A task never gets more than the user gave the thread. */
export function narrowed(parent: PermissionMode, modes: readonly PermissionMode[]): PermissionMode {
  const limit = PERMISSION_MODES.indexOf(parent)
  return PERMISSION_MODES.findLast((mode, rank) => rank <= limit && modes.includes(mode)) ?? PERMISSION_MODES[0]
}

function taskText(outcome: TaskOutcome): string {
  const report = (end: string) => ("lastAnswer" in outcome && outcome.lastAnswer ? `\n\nIts last report before it ${end}:\n\n${outcome.lastAnswer}` : "")
  if (outcome.status === "failed") return outcome.error ? `The task failed: ${outcome.error}${report("failed")}` : "The task ended without an answer."
  if (outcome.status === "stopped") return `The task was stopped before it finished.${report("was stopped")}`
  return outcome.stopReasons.length ? `${outcome.answer}\n\nIts turn was stopped after this answer:\n\n${outcome.stopReasons.join("\n\n")}` : outcome.answer
}
