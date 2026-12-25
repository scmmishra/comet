import { DEFAULT_MODEL, type AgentId, type AgentInfo, type ModelOption, type QueuedMessage, type ThreadEvent, type ThreadItem } from "@comet/protocol"
import { errorMessage } from "../platform/errors"
import type { Driver, DriverSession, DriverSessionConfig } from "./driver"
import type { Agents } from "./registry"
import { WorkWatch } from "./work"

export type RunRequest = Extract<ThreadItem, { readonly type: "permission" | "question" }>
export interface RunWatch { readonly item?: (item: ThreadItem) => void; readonly removeItems?: (ids: readonly string[]) => void; readonly request: (item: RunRequest, session: DriverSession) => void }
/** `unread` holds the messages a run that stopped or failed left behind. While `held` is true the run stays open, and its owner calls `settle` once it no longer is. */
export interface RunsWatch extends RunWatch { readonly held?: () => boolean; readonly began?: () => void; readonly background?: () => void; readonly ended: (outcome: RunOutcome, unread: readonly string[]) => void }
export type RunOutcome =
  | { readonly status: "completed"; readonly answer: string; readonly stopReasons: readonly string[]; readonly output?: unknown }
  | { readonly status: "failed"; readonly error?: string; readonly lastAnswer?: string }
  | { readonly status: "stopped"; readonly lastAnswer?: string }
/** `starts` is called right before the message starts a turn. */
interface Message { readonly text: string; readonly starts?: (() => void) | undefined }
export interface Run { readonly session: DriverSession; readonly done: Promise<RunOutcome>; stop(): void; close(): void }

export class SessionRuns {
  readonly session: DriverSession
  private readonly items = new Map<string, ThreadItem>()
  private readonly work = new WorkWatch({ turnEnded: () => this.turnEnded(), holdEnded: () => this.settle() }, () => this.watch.held?.() ?? false)
  // What the session emits before its first message, held until that message begins a run.
  private early?: ThreadEvent[] = []
  // `cut` says that a stop ended the last turn. `restart` holds the message that waits for the interrupted turn to end.
  private run?: { failed: boolean; stopping: boolean; cut: boolean; restart?: string }
  private readonly queue: (Message & Pick<QueuedMessage, "id">)[] = []
  private readonly forNextRun: Message[] = []
  private steering = false
  private closed = false

  constructor(agent: Pick<Driver, "open">, dir: string, config: Omit<DriverSessionConfig, "onUnsent">, private readonly watch: RunsWatch) {
    this.session = agent.open(dir, (event) => this.take(event), { ...config, onUnsent: (messages) => this.unread(messages) })
  }

  get running() { return this.run !== undefined }
  /** A turn runs, and nothing is ending it. */
  get turnRuns() { return this.running && !this.halting && this.session.busy }
  get holdsNextRun() { return this.forNextRun.length > 0 }
  get subagentIds() { return this.work.subagentIds }
  get background() { return this.work.background }
  setAwaited(ids: readonly string[], waiting: boolean) { return this.work.setAwaited(ids, waiting) }

  /** Starts a run. A message to an open run waits for the session to settle, and is then its next turn. */
  send(prompt: string, starts?: () => void) {
    if (this.run) { this.queue.push({ id: crypto.randomUUID(), text: prompt, starts }); return this.settle() }
    this.begin()
    const early = this.early ?? []
    this.early = undefined
    for (const event of early) this.take(event)
    if (this.run) { starts?.(); this.session.send(prompt) }
  }
  /** Goes on with the open run if nothing in the session holds it: starts its next turn, or ends it. */
  settle() { if (this.work.sessionSettled) this.turnEnded() }
  /** Keeps the message until the run that is stopping has ended. It then starts the next one. */
  sendNextRun(prompt: string, starts?: () => void) { this.forNextRun.push({ text: prompt, starts }) }
  dropNextRun() {
    const dropped = this.forNextRun.splice(0)
    if (this.run) for (const { text, starts } of dropped) this.send(text, starts)
  }
  steer(prompt: string) {
    // Antigravity ends a turn that only waits on background work, and takes the steer as the next turn. The run goes on through both.
    this.steering = true
    try { this.session.steer!(prompt) } finally { this.steering = false }
    if (!this.session.busy) this.turnEnded()
  }
  restart(prompt: string) {
    if (!this.run) return
    this.run.restart = prompt
    this.interrupt()
  }
  stop() {
    if (!this.run) return
    if (!this.session.busy) return this.end(true)
    this.run.stopping = true
    this.interrupt()
  }
  /** Fails the open run and closes the session. */
  fail(message: string) { this.addError(message); this.close() }
  close() {
    if (this.closed) return
    this.closed = true
    this.dropNextRun()
    this.session.close()
    this.end(true)
  }

  private get halting() { return !!this.run && (this.run.stopping || this.run.restart !== undefined) }
  private interrupt() { void this.session.interrupt().catch(() => undefined) }
  private addError(message: string) { this.items.set("run-failed", { type: "error", id: "run-failed", message }) }
  private unread(messages: readonly Pick<QueuedMessage, "id" | "text">[]) {
    if (this.run) this.queue.unshift(...messages.filter(({ id }) => !this.queue.some((queued) => queued.id === id)))
  }
  private begin() {
    if (this.run) return
    this.items.clear()
    this.run = { failed: false, stopping: false, cut: false }
    this.watch.began?.()
  }
  private end(stopped = false) {
    if (!this.run) return
    const { restart } = this.run, unread = [...(restart !== undefined ? [restart] : []), ...this.queue.splice(0).map(({ text }) => text)]
    this.run = undefined
    this.work.clearAwaited()
    this.watch.ended(outcomeOf([...this.items.values()], stopped), unread)
    if (this.holdsNextRun) this.onceTurnIsOver(() => { if (!this.run?.stopping) for (const { text, starts } of this.forNextRun.splice(0)) this.send(text, starts) })
  }
  // A driver may still be tidying up after the turn whose end it reports, and would take a message sent right then down with it.
  private onceTurnIsOver(send: () => void) {
    queueMicrotask(() => { try { send() } catch (error) { this.addError(errorMessage(error)); this.end() } })
  }
  private turnEnded() {
    const run = this.run
    if (!run || this.steering) return
    if (run.stopping) return this.end(true)
    if (run.restart !== undefined) return this.nextTurn()
    if (run.failed) return this.end()
    if (!this.work.sessionSettled) return
    const goOn = () => { if (!run.cut && this.queue.length) this.nextTurn(); else if (run.cut || this.work.settled) this.end() }, owed = this.session.owedTurn?.()
    if (!owed) return goOn()
    void owed.then(() => { if (this.run === run && !this.session.busy) goOn() })
  }
  private nextTurn() {
    const run = this.run!
    this.onceTurnIsOver(() => {
      if (this.run !== run || this.session.busy) return
      const { restart } = run
      if (restart === undefined) {
        if (!this.work.sessionSettled || !this.queue.length) return
        const { text, starts } = this.queue.shift()!
        starts?.()
        return this.session.send(text)
      }
      run.restart = undefined
      // The interrupted turn's answer or error is not the run's.
      this.items.clear()
      this.session.send(restart)
    })
  }
  // Claude Code and Codex go on from an interrupted turn with a steer it did not read, as a turn of its own, and never report that they were idle.
  private haltAgain() {
    const run = this.run
    queueMicrotask(() => { if (this.run === run && this.halting && this.session.busy) this.interrupt() })
  }
  private setItem(item: ThreadItem) { this.items.set(item.id, item); this.watch.item?.(item) }
  private take(event: ThreadEvent) {
    if (this.closed) return
    if (this.early) return void this.early.push(event)
    if (event.kind === "status" && event.busy) { this.begin(); this.run!.failed = this.run!.cut = false }
    this.work.take(event)
    if (event.kind === "background") return this.watch.background?.()
    if (event.kind === "items.remove") { event.ids.forEach((id) => this.items.delete(id)); this.watch.removeItems?.(event.ids); return }
    if (event.kind === "text.delta" || event.kind === "thought.delta") {
      const current = this.items.get(event.id)
      if (event.kind === "text.delta" && current?.type === "text") this.setItem({ ...current, text: current.text + event.delta })
      else if (event.kind === "thought.delta" && current?.type === "thinking") this.setItem({ ...current, text: current.text + event.delta, ...(event.label !== undefined ? { label: event.label } : {}) })
      return
    }
    if (event.kind !== "item") return
    if (event.item.type === "permission" || event.item.type === "question") return this.watch.request(event.item, this.session)
    if (event.item.type === "user") { if (this.halting && !event.item.steered && !event.item.selfStarted) this.unread([event.item]); return }
    this.setItem(event.item)
    if (event.item.type === "result" && this.run) { this.run.cut = !!event.item.stopped; if (this.halting) this.haltAgain() }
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
