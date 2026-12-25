import { DEFAULT_MODEL, type AgentId, type AgentInfo, type ModelOption, type ThreadEvent, type ThreadItem } from "@comet/protocol"
import type { Driver, DriverSession, DriverSessionConfig } from "./driver"
import type { Agents } from "./registry"
import { WorkWatch } from "./work"

export type RunRequest = Extract<ThreadItem, { readonly type: "permission" | "question" }>
export interface RunWatch { readonly item?: (item: ThreadItem) => void; readonly removeItems?: (ids: readonly string[]) => void; readonly request: (item: RunRequest, session: DriverSession) => void }
export interface RunsWatch extends RunWatch { readonly began?: () => void; readonly ended: (outcome: RunOutcome) => void }
export type RunOutcome =
  | { readonly status: "completed"; readonly answer: string; readonly stopReasons: readonly string[]; readonly output?: unknown }
  | { readonly status: "failed"; readonly error?: string; readonly lastAnswer?: string }
  | { readonly status: "stopped"; readonly lastAnswer?: string }
export interface Run { readonly session: DriverSession; readonly done: Promise<RunOutcome>; stop(): void; close(): void }

export class SessionRuns {
  readonly session: DriverSession
  private readonly items = new Map<string, ThreadItem>()
  private readonly work = new WorkWatch({ turnEnded: () => this.turnEnded(), subagentsEnded: () => { if (this.work.settled) this.turnEnded() } })
  // What the session emits before its first message, held until that message begins a run.
  private early?: ThreadEvent[] = []
  private run?: { failed: boolean; stopping: boolean }
  private closed = false

  constructor(agent: Pick<Driver, "open">, dir: string, config: DriverSessionConfig, private readonly watch: RunsWatch) {
    this.session = agent.open(dir, (event) => this.take(event), config)
  }

  get running() { return this.run !== undefined }
  get subagentIds() { return this.work.subagentIds }

  send(prompt: string) {
    this.begin()
    const early = this.early ?? []
    this.early = undefined
    for (const event of early) this.take(event)
    if (this.run) this.session.send(prompt)
  }
  stop() {
    if (!this.run) return
    if (!this.session.busy) return this.end(true)
    this.run.stopping = true
    void this.session.interrupt().catch(() => undefined)
  }
  fail(message: string) {
    if (!this.run) return
    this.items.set("run-failed", { type: "error", id: "run-failed", message })
    this.end()
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.session.close()
    this.end(true)
  }

  private begin() {
    if (this.run) return
    this.items.clear()
    this.run = { failed: false, stopping: false }
    this.watch.began?.()
  }
  private end(stopped = false) {
    if (!this.run) return
    this.run = undefined
    this.watch.ended(outcomeOf([...this.items.values()], stopped))
  }
  private turnEnded() {
    const run = this.run
    if (!run) return
    if (run.stopping || run.failed) return this.end(run.stopping)
    if (!this.work.settled) return
    const owed = this.session.owedTurn?.()
    if (!owed) return this.end()
    void owed.then(() => { if (this.run === run && !this.session.busy) this.end() })
  }
  private setItem(item: ThreadItem) { this.items.set(item.id, item); this.watch.item?.(item) }
  private take(event: ThreadEvent) {
    if (this.closed) return
    if (this.early) return void this.early.push(event)
    if (event.kind === "status" && event.busy) { this.begin(); this.run!.failed = false }
    this.work.take(event)
    if (event.kind === "items.remove") { event.ids.forEach((id) => this.items.delete(id)); this.watch.removeItems?.(event.ids); return }
    if (event.kind === "text.delta" || event.kind === "thought.delta") {
      const current = this.items.get(event.id)
      if (event.kind === "text.delta" && current?.type === "text") this.setItem({ ...current, text: current.text + event.delta })
      else if (event.kind === "thought.delta" && current?.type === "thinking") this.setItem({ ...current, text: current.text + event.delta, ...(event.label !== undefined ? { label: event.label } : {}) })
      return
    }
    if (event.kind !== "item") return
    if (event.item.type === "permission" || event.item.type === "question") return this.watch.request(event.item, this.session)
    if (event.item.type === "user") return
    this.setItem(event.item)
    if (event.item.type === "error" && this.run) { this.run.failed = true; if (!this.session.busy) this.end() }
  }
}

/** One run in a session that is never saved, and closes when the run ends. */
export function startRun(agent: Pick<Driver, "open">, dir: string, run: Pick<DriverSessionConfig, "settings" | "outputSchema">, prompt: string, watch: RunWatch): Run {
  const { promise: done, resolve } = Promise.withResolvers<RunOutcome>()
  const runs: SessionRuns = new SessionRuns(agent, dir, { ...run, onSessionId: () => {}, ephemeral: true, reportsIdle: true }, { ...watch, ended: (outcome) => { runs.close(); resolve(outcome) } })
  runs.send(prompt)
  return { session: runs.session, done, stop: () => runs.stop(), close: () => runs.close() }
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

export function resolveRunAgent(agents: Pick<Agents, "get" | "info">, id: AgentId, model?: unknown, effort?: unknown) {
  const agent = agents.get(id), info = agents.info(id)!
  const blocked = notReady(info)
  if (blocked) throw new Error(blocked)
  const picked = chosenModel(info, model)
  return { agent, info, model: picked, effort: chosenEffort(info, picked, effort) }
}

function outcomeOf(items: readonly ThreadItem[], stopped: boolean): RunOutcome {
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
