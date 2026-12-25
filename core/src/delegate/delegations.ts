import { isSlashCommand, PERMISSION_MODES, type AgentId, type AgentInfo, type PermissionAnswer, type PermissionMode, type RunSettings, type ThreadEvent, type ThreadItem } from "@comet/protocol"
import { taskEndedPrompt } from "../engine/handoff"
import type { ToolResult } from "../engine/mcp/server"
import type { ToolGroup } from "../engine/mcp/tool"
import type { Agents } from "../engine/registry"
import { notReady, resolveRunAgent } from "../engine/run"
import type { StoredTask } from "../engine/store"
import { SubagentTracker } from "../engine/subagents"
import { trimString } from "../platform/text"
import { DelegatedTask } from "./task"
import { DELEGATE, INSTRUCTIONS, LIST_AGENTS, taskWords } from "./tools"

// agy stops a tool call after 3 minutes, so `delegate` must return well before that.
export const WAIT_MS = 30_000

export interface DelegationHost { readonly threadId: string; readonly project: string; readonly escapesMidPromptSlashCommands?: boolean; settings(): RunSettings; emit(event: ThreadEvent): void; wake(text: string): void; taskEnded(): void }
export interface Handoffs {
  readonly tools: ToolGroup; answerPermission(requestId: string, answer: PermissionAnswer): boolean
  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined): boolean
  pending(): ThreadItem[]; running(): boolean; stop(): void; stopTask(id: string): boolean; close(): void
}
// `waiting` holds the tasks whose `delegate` call has not returned yet.
interface ThreadTasks { readonly host: DelegationHost; readonly tracker: SubagentTracker; readonly tasks: Map<string, DelegatedTask>; readonly waiting: Set<DelegatedTask> }

export class Delegations {
  constructor(private readonly agents: Pick<Agents, "get" | "all" | "info" | "store">, private readonly waitMs = WAIT_MS) {}

  open(host: DelegationHost): Handoffs {
    const thread: ThreadTasks = { host, tracker: new SubagentTracker(host.emit), tasks: new Map(), waiting: new Set() }, { tasks, waiting } = thread
    const all = () => [...tasks.values()]
    return {
      tools: {
        instructions: INSTRUCTIONS, tools: [LIST_AGENTS, DELEGATE],
        call: async (name, input, signal) => name === LIST_AGENTS.name ? { text: JSON.stringify({ agents: this.agents.all().flatMap((a) => listed(this.agents.info(a.id))) }, null, 2) } : this.delegate(thread, input, signal),
      },
      answerPermission: (id, reply) => all().some((t) => t.answerPermission(id, reply)),
      answerQuestion: (id, answers) => all().some((t) => t.answerQuestion(id, answers)),
      pending: () => all().flatMap((t) => t.pending),
      running: () => all().some((t) => t.running),
      // Stopping a turn stops the tasks its own calls still wait on. A task from an earlier turn stops only by its id or with the session.
      stop: () => { for (const t of [...waiting]) t.stop() },
      stopTask: (id) => { const t = tasks.get(id); if (!t?.running) return false; t.stop(); return true },
      close: () => { for (const t of all()) t.close(); tasks.clear() },
    }
  }

  private async delegate({ host, tracker, tasks, waiting }: ThreadTasks, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const prompt = trimString(input.task)
    if (!prompt) throw new Error("`task` says what the agent should do. It cannot be empty.")
    const agentId = String(input.agent ?? "") as AgentId, found = this.agents.info(agentId)
    if (!found) throw new Error(`Comet runs no agent called "${agentId}". Call list_agents to see the agents it runs.`)
    if (found.state !== "ready") throw new Error(`${notReady(found)} The user can set it up in Comet's Settings, under Providers.`)
    const { agent: driver, info, model, effort } = resolveRunAgent(this.agents, agentId, input.model, input.effort)
    const settings: RunSettings = { agent: info.id, model: model.value, ...(effort ? { effort } : {}), permissionMode: narrowed(host.settings().permissionMode, model.permissionModes) }

    const { store } = this.agents, { project } = host, title = trimString(input.title) ?? taskWords(prompt)
    const saved: StoredTask = { model: model.value, ...(effort ? { effort } : {}), run: 0 }
    const id = store.createThread({ project, agent: info.id, title, parentThreadId: host.threadId, task: saved })
    const { promise: reply, resolve } = Promise.withResolvers<ToolResult>()
    const task: DelegatedTask = new DelegatedTask({ id, saved, driver, project, settings, title, modelName: model.runs ?? model.label, prompt }, store, tracker, {
      request: (item) => host.emit({ kind: "item", item }),
      ended: ({ run, status, text, stopped }) => {
        if (waiting.has(task)) { answer({ text, isError: status !== "completed" }); task.markDelivered() }
        else if (!stopped) {
          const wake = taskEndedPrompt(`Task ${id} ended${run > 1 ? ` run ${run}` : ""}.\n\n${text}`, `Comet: ${info.name} ended the task “${title}”.`)
          host.wake(host.escapesMidPromptSlashCommands ? inertCommands(wake) : wake)
          task.markDelivered()
        }
        host.taskEnded()
      },
    })
    // Leaves `waiting` as the call returns, so an answer is never both returned and sent, or neither.
    const answer = (result: ToolResult) => { waiting.delete(task); clearTimeout(timer); signal.removeEventListener("abort", detach); resolve(result) }
    // A stopped task answers its call once it settles, so the call never promises an answer that will not come.
    const detach = () => { if (!task.stopping) answer({ text: `The task is still running, as task ${id}. Comet will send you its answer in a message when it ends. Do not wait or check for it. Go on with other work, or end your turn.` }) }
    const timer = setTimeout(detach, this.waitMs)
    tasks.set(id, task); waiting.add(task)
    try { task.send(driver.escapesMidPromptSlashCommands ? inertCommands(prompt) : prompt) } catch (error) { task.close(); tasks.delete(id); throw error }
    if (signal.aborted) detach(); else signal.addEventListener("abort", detach, { once: true })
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
