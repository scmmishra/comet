import { DEFAULT_MODEL, type AgentId, type AgentInfo, type ModelOption, type ThreadEvent, type ThreadItem } from "@comet/protocol"
import type { Driver, DriverSession, DriverSessionConfig } from "./driver"
import type { Agents } from "./registry"

export type TaskRequest = Extract<ThreadItem, { readonly type: "permission" | "question" }>
export interface TaskWatch { readonly item?: (item: ThreadItem) => void; readonly removeItems?: (ids: readonly string[]) => void; readonly request: (item: TaskRequest, session: DriverSession) => void }
export type TaskOutcome =
  | { readonly status: "completed"; readonly answer: string; readonly stopReasons: readonly string[]; readonly output?: unknown }
  | { readonly status: "failed"; readonly error?: string; readonly lastAnswer?: string }
  | { readonly status: "stopped"; readonly lastAnswer?: string }
export interface Task { readonly session: DriverSession; readonly done: Promise<TaskOutcome>; stop(): void; close(): void }

export function startTask(agent: Pick<Driver, "open">, dir: string, run: Pick<DriverSessionConfig, "settings" | "outputSchema">, prompt: string, watch: TaskWatch): Task {
  const items = new Map<string, ThreadItem>(), runningSubagents = new Set<string>()
  const early: ThreadEvent[] = []
  let session: DriverSession | undefined
  let failed = false, stopping = false, ended = false
  const { promise: done, resolve } = Promise.withResolvers<TaskOutcome>()

  const finish = (stopped = false) => {
    if (ended) return
    ended = true
    session?.close()
    resolve(outcomeOf([...items.values()], stopped))
  }
  const turnEnded = () => {
    if (stopping || failed) return finish(stopping)
    if (runningSubagents.size) return
    const owed = session?.owedTurn?.()
    if (!owed) return finish()
    void owed.then(() => session?.busy || finish())
  }
  const setItem = (item: ThreadItem) => { items.set(item.id, item); watch.item?.(item) }
  const emit = (event: ThreadEvent) => {
    if (ended) return
    if (!session) return void early.push(event)
    if (event.kind === "status") { if (event.busy) failed = false; else turnEnded(); return }
    if (event.kind === "subagent" || event.kind === "subagent.meta") {
      if (event.subagent.status === "running") runningSubagents.add(event.subagent.id)
      else { runningSubagents.delete(event.subagent.id); if (!runningSubagents.size && !session.busy) turnEnded() }
      return
    }
    if (event.kind === "items.remove") { event.ids.forEach((id) => items.delete(id)); watch.removeItems?.(event.ids); return }
    if (event.kind === "text.delta" || event.kind === "thought.delta") {
      const current = items.get(event.id)
      if (event.kind === "text.delta" && current?.type === "text") setItem({ ...current, text: current.text + event.delta })
      else if (event.kind === "thought.delta" && current?.type === "thinking") setItem({ ...current, text: current.text + event.delta, ...(event.label !== undefined ? { label: event.label } : {}) })
      return
    }
    if (event.kind !== "item") return
    if (event.item.type === "permission" || event.item.type === "question") return watch.request(event.item, session)
    if (event.item.type === "user") return
    setItem(event.item)
    if (event.item.type === "error") { failed = true; if (!session.busy) finish() }
  }
  session = agent.open(dir, emit, { ...run, onSessionId: () => {}, ephemeral: true })
  for (const event of early.splice(0)) emit(event)
  if (!ended) session.send(prompt)
  return {
    session, done,
    stop: () => { if (!ended) { if (!session.busy) finish(true); else { stopping = true; void session.interrupt().catch(() => undefined) } } },
    close: () => finish(true),
  }
}

export const notReady = (info: AgentInfo) => (info.state === "ready" ? undefined : `${info.name} is not ready: ${(info.problem ?? info.state).replace(/\.$/, "")}.`)

export function chosenModel(info: AgentInfo, asked: unknown): ModelOption {
  const wanted = typeof asked === "string" && asked.trim() ? asked.trim().toLowerCase() : DEFAULT_MODEL
  const model = info.models.find((m) => [m.value, m.label, m.runs].some((name) => name?.toLowerCase() === wanted))
  if (!model) throw new Error(`${info.name} has no model called "${String(asked)}". Its models are: ${info.models.map((m) => m.value).join(", ")}.`)
  return model
}

export function chosenEffort(info: AgentInfo, model: ModelOption, asked: unknown): string | undefined {
  if (typeof asked !== "string" || !asked.trim()) return undefined
  const effort = asked.trim().toLowerCase()
  if (!model.efforts.includes(effort)) throw new Error(`${info.name}'s ${model.label} has no effort level "${asked}". ${model.efforts.length ? `Its levels are: ${model.efforts.join(", ")}.` : "It takes none."}`)
  return effort
}

export function resolveTaskAgent(agents: Pick<Agents, "get" | "info">, id: AgentId, model?: unknown, effort?: unknown) {
  const agent = agents.get(id), info = agents.info(id)!
  const blocked = notReady(info)
  if (blocked) throw new Error(blocked)
  const picked = chosenModel(info, model)
  return { agent, info, model: picked, effort: chosenEffort(info, picked, effort) }
}

function outcomeOf(items: readonly ThreadItem[], stopped: boolean): TaskOutcome {
  const answerAt = (list: readonly ThreadItem[]) => list.findLastIndex((i) => i.type === "text" && i.text.trim())
  const lastAnswer = (list: readonly ThreadItem[]) => { const a = list[answerAt(list)]; return a?.type === "text" ? { lastAnswer: a.text } : {} }
  const errorAt = items.findLastIndex((i) => i.type === "error")
  const error = items[errorAt]
  if (error?.type === "error") return { status: "failed", error: error.message, ...lastAnswer(items.slice(0, errorAt)) }
  const result = items.findLast((i) => i.type === "result")
  if (stopped || (result?.type === "result" && result.stopped)) return { status: "stopped", ...lastAnswer(items) }
  const output = result?.type === "result" && result.output !== undefined ? { output: result.output } : undefined
  const answeredAt = answerAt(items), answer = items[answeredAt]
  if (answer?.type !== "text" && !output) return { status: "failed" }
  const stopReasons = items.slice(answeredAt + 1).flatMap((i) => (i.type === "notice" && i.stopsTurn ? [i.text] : []))
  return { status: "completed", answer: answer?.type === "text" ? answer.text : "", stopReasons, ...output }
}
