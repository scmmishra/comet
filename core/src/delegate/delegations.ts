import { isSlashCommand, PERMISSION_MODES, type AgentId, type AgentInfo, type PermissionAnswer, type PermissionMode, type RunSettings, type ThreadEvent, type ThreadItem } from "@comet/protocol"
import type { DriverSession } from "../engine/driver"
import { taskEndedPrompt } from "../engine/handoff"
import type { ToolResult } from "../engine/mcp/server"
import type { ToolGroup } from "../engine/mcp/tool"
import type { Agents } from "../engine/registry"
import { SubagentTracker } from "../engine/subagents"
import { notReady, resolveTaskAgent, startTask, type TaskOutcome } from "../engine/tasks"
import { trimString } from "../platform/text"
import { DELEGATE, INSTRUCTIONS, LIST_AGENTS, taskWords } from "./tools"

// agy stops a tool call after 3 minutes, so `delegate` must return well before that.
export const WAIT_MS = 30_000

export interface DelegationHost { readonly project: string; readonly escapesMidPromptSlashCommands?: boolean; settings(): RunSettings; emit(event: ThreadEvent): void; wake(text: string): void; taskEnded(): void }
export interface Handoffs {
  readonly tools: ToolGroup; answerPermission(requestId: string, answer: PermissionAnswer): boolean
  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined): boolean
  pending(): ThreadItem[]; running(): boolean; stop(): void; stopTask(id: string): boolean; close(): void
}
type Child = { readonly id: string; readonly session: DriverSession; readonly requests: Map<string, ThreadItem>; detached(): boolean; stop(): void; close(): void }

/** A task gets no Comet tools, so it cannot hand its work on. */
export class Delegations {
  constructor(private readonly agents: Pick<Agents, "get" | "all" | "info">, private readonly waitMs = WAIT_MS) {}

  open(host: DelegationHost): Handoffs {
    const children = new Set<Child>()
    const answer = (id: string, give: (s: DriverSession) => void) => { const c = [...children].find((x) => x.requests.has(id)); c && give(c.session); return !!c }
    return {
      tools: {
        instructions: INSTRUCTIONS, tools: [LIST_AGENTS, DELEGATE],
        call: async (name, input, signal) => name === LIST_AGENTS.name ? { text: JSON.stringify({ agents: this.agents.all().flatMap((a) => listed(this.agents.info(a.id))) }, null, 2) } : this.delegate(host, children, input, signal),
      },
      answerPermission: (id, reply) => answer(id, (s) => s.answerPermission(id, reply)),
      answerQuestion: (id, answers) => answer(id, (s) => s.answerQuestion(id, answers)),
      pending: () => [...children].flatMap((c) => [...c.requests.values()]),
      running: () => children.size > 0,
      // Stopping a turn stops the tasks its own calls still wait on. A task from an earlier turn stops only by its id or with the session.
      stop: () => { for (const c of children) if (!c.detached()) c.stop() },
      stopTask: (id) => { const c = [...children].find((x) => x.id === id); c?.stop(); return !!c },
      close: () => { for (const c of [...children]) c.close(); children.clear() },
    }
  }

  private async delegate(host: DelegationHost, children: Set<Child>, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const task = trimString(input.task)
    if (!task) throw new Error("`task` says what the agent should do. It cannot be empty.")
    const agentId = String(input.agent ?? "") as AgentId, found = this.agents.info(agentId)
    if (!found) throw new Error(`Comet runs no agent called "${agentId}". Call list_agents to see the agents it runs.`)
    if (found.state !== "ready") throw new Error(`${notReady(found)} The user can set it up in Comet's Settings, under Providers.`)
    const { agent: driver, info, model, effort } = resolveTaskAgent(this.agents, agentId, input.model, input.effort)
    const settings: RunSettings = { agent: info.id, model: model.value, ...(effort ? { effort } : {}), permissionMode: narrowed(host.settings().permissionMode, model.permissionModes) }

    const tracker = new SubagentTracker(host.emit), id = `delegated:${crypto.randomUUID()}`, requests = new Map<string, ThreadItem>()
    const running = startTask(driver, host.project, { settings }, driver.escapesMidPromptSlashCommands ? inertCommands(task) : task, {
      item: (item) => tracker.addItems(id, [item], true), removeItems: (ids) => tracker.removeItems(id, ids),
      request: (item) => { if (item.answered) requests.delete(item.requestId); else requests.set(item.requestId, item); host.emit({ kind: "item", item }) },
    })
    const title = trimString(input.title) ?? taskWords(task)
    tracker.open(id, { description: title, agent: info.id, model: model.runs ?? model.label, background: false, prompt: task })
    // A task that reported an error and was then stopped ends as failed, so its status cannot say it was stopped.
    let stopped = false, detached = false
    const child: Child = { id, session: running.session, requests, detached: () => detached, stop: () => { stopped = true; running.stop() }, close: () => { stopped = true; running.close() } }
    children.add(child)
    const { promise: reply, resolve } = Promise.withResolvers<ToolResult>()
    // Sets `detached` as the call returns, so an answer is never both returned and sent, or neither.
    // A stopped task answers its call once it settles, so the call never promises an answer that will not come.
    const detach = () => { if (stopped) return; detached = true; resolve({ text: `The task is still running, as task ${id}. Comet will send you its answer in a message when it ends. Do not wait or check for it. Go on with other work, or end your turn.` }) }
    const timer = setTimeout(detach, this.waitMs)
    if (signal.aborted) detach(); else signal.addEventListener("abort", detach, { once: true })
    void running.done.then((outcome) => {
      clearTimeout(timer); signal.removeEventListener("abort", detach); children.delete(child)
      const text = taskText(outcome)
      tracker.end(id, outcome.status, Date.now(), { summary: taskWords(text) })
      if (!detached) resolve({ text, isError: outcome.status !== "completed" })
      else if (!stopped && outcome.status !== "stopped") {
        const wake = taskEndedPrompt(`Task ${id} ended.\n\n${text}`, `Comet: ${info.name} ended the task “${title}”.`)
        host.wake(host.escapesMidPromptSlashCommands ? inertCommands(wake) : wake)
      }
      host.taskEnded()
    })
    return reply
  }
}

function listed(info: AgentInfo | undefined) {
  if (!info || info.state === "checking") return []
  const models = info.models.map((m) => ({ model: m.value, name: m.runs ?? m.label, ...(m.efforts.length ? { efforts: m.efforts, ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}) } : {}) }))
  return [{ agent: info.id, name: info.name, ready: info.state === "ready", ...(info.state === "ready" ? { models } : { problem: info.problem ?? info.state }) }]
}
// agy runs a known slash command found anywhere in a prompt, so a task must not carry one.
const inertCommands = (task: string) => { const lead = isSlashCommand(task) ? /^\s*\S+/.exec(task)![0] : ""; return lead + task.slice(lead.length).replace(/(?<=^|\s)\/(?=[^\s/]+(?:\s|$))/gu, "/\u2060") }
/** A task never gets more than the user gave the thread. */
export const narrowed = (parent: PermissionMode, modes: readonly PermissionMode[]): PermissionMode =>
  PERMISSION_MODES.findLast((mode, rank) => rank <= PERMISSION_MODES.indexOf(parent) && modes.includes(mode)) ?? PERMISSION_MODES[0]
function taskText(outcome: TaskOutcome): string {
  const report = (end: string) => ("lastAnswer" in outcome && outcome.lastAnswer ? `\n\nIts last report before it ${end}:\n\n${outcome.lastAnswer}` : "")
  if (outcome.status === "failed") return outcome.error ? `The task failed: ${outcome.error}${report("failed")}` : "The task ended without an answer."
  if (outcome.status === "stopped") return `The task was stopped before it finished.${report("was stopped")}`
  return outcome.stopReasons.length ? `${outcome.answer}\n\nIts turn was stopped after this answer:\n\n${outcome.stopReasons.join("\n\n")}` : outcome.answer
}
