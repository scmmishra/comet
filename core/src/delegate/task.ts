import { followUpFor, isSlashCommand, PERMISSION_MODES, type PermissionAnswer, type PermissionMode, type RunSettings, type ThreadItem } from "@comet/protocol"
import { canSteer, type Driver, type McpEndpoint } from "../engine/driver"
import { notePrompt, stripPromptWrappers, unwrapUserItem } from "../engine/handoff"
import { SessionRuns, type Message, type RunOutcome, type RunRequest } from "../engine/run"
import type { LoopStore, TaskRunStatus } from "../engine/store"
import type { SubagentTracker } from "../engine/subagents"
import { firstLine } from "../platform/text"
import { newsAbout, type TaskNews } from "./news"
import type { LiveTask } from "./status"
import { readOutput, type OutputAsk } from "./output"
import { isMessage, SHOWN } from "./subagent"
import { taskWords, type SendMode } from "./tools"

/** Who stopped a task: the user, or the agent that delegated it, with a reason. `alone` says that the user picked this task, and did not stop the thread or a task above it. */
export type StopCause = { readonly by: "user"; readonly alone?: true } | { readonly by: "agent"; readonly reason: string }
/** What an agent must know of its tasks that the user stopped. The note is owed until it is `told`. `runs` holds the `runKey` of each run it names. */
export interface StopNote { readonly text: string; readonly runs: readonly string[]; told(reached: boolean): void }
export const runKey = (task: string, run: number) => `${task}:${run}`
/** Puts the note before the message, unless that is a slash command, which an agent runs only from the start of a message. */
export function withStopNote({ text, told }: Pick<Message, "text" | "told">, note: StopNote | undefined): Pick<Message, "text" | "told"> {
  if (!note || isSlashCommand(text)) return { text, told }
  return { text: notePrompt(note.text, text), told: (reached) => { note.told(reached); told?.(reached) } }
}
/** The tasks under a thread or a task, at any depth. */
export interface TasksUnder {
  answerPermission(requestId: string, answer: PermissionAnswer): boolean
  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined): boolean
  pending(): RunRequest[]; running(): boolean; idle(): boolean; close(): void
  /** `refuse` says that the agent above them is stopped too. It can then start no task until `stopOver`. */
  stopAll(cause: StopCause | undefined, refuse: boolean): void
  stopOver(): void
  /** The user's Stop on one task. */
  stopTask(id: string): boolean
  /** The note the agent above them is owed, without the runs in `named`. */
  stopNote(named?: ReadonlySet<string>): StopNote | undefined
  /** Says whether news of a task reached the agent above it. */
  told(newsId: string, reached: boolean): void
  /** Brings every live task to the permission mode of the thread above it, from the top down. */
  followMode(): Promise<void>
}
export interface TaskSpec {
  readonly id: string; readonly run: number; readonly driver: Driver; readonly project: string; readonly settings: RunSettings
  readonly modelName: string; readonly resume?: string; readonly tools?: McpEndpoint
  readonly tasks: TasksUnder
  /** How long the session stays open with no run and no background command, in this task and the tasks under it. */
  readonly idleMs: number
}
/** `hasOutput` says that the run submitted the data it was asked for. `returned` says that a wait took the result. `cause` says who stopped the run, unless the task goes on with a message it got since. `leftRunning` names the background commands that still run. */
export interface RunReport { readonly run: number; readonly status: TaskRunStatus; readonly text: string; readonly hasOutput: boolean; readonly returned: boolean; readonly cause?: StopCause; readonly leftRunning: readonly string[] }
export interface TaskHooks {
  /** The task asked a question that no wait took. */
  readonly asked: (requestId: string) => void
  readonly request: (item: ThreadItem) => void; readonly ended: (report: RunReport) => void; readonly closed: () => void
  /** The most the task may have now. */
  readonly permissionMode: () => PermissionMode
}
export interface WaitEnd { readonly timedOut: boolean; readonly gaveUp: boolean }
export type Delivery = "started" | "steered" | "queued" | "restarted"

type TaskStore = Pick<LoopStore, "getThreadById" | "updateThreadById" | "saveTaskRun">

export class DelegatedTask implements LiveTask {
  private readonly runs: SessionRuns
  /** The `clientRequestId`s of the messages it took. */
  readonly taken = new Set<string>()
  private readonly requests = new Map<string, RunRequest>()
  // The questions the parent's agent knows of.
  private readonly heard = new Set<string>()
  // What ends each wait, and whether it takes the result or the question, so that no message about it goes out.
  private readonly waits = new Map<() => void, () => boolean>()
  private run: number
  /** Its mode is the one the agent runs in now. */
  settings: RunSettings
  // The most Comet last let it have. Unknown after the agent refused to go down to it.
  private ceiling?: PermissionMode
  // It carries out a plan the user approved. It may then run in Supervised under a thread in plan mode.
  private planApproved = false
  // Outlives the run it stopped, until the next message to the task. Meanwhile a turn the agent starts by itself is stopped, and is no run.
  private stopped?: { readonly status: "cancelled" | "interrupted"; readonly cause?: StopCause }
  // The data the open run was asked for, and what it submitted.
  private owed?: { readonly ask: OutputAsk; readonly output?: unknown }
  private quiet = false
  // The runs of its tasks that a message of the open run, or one kept for the next, tells it the user stopped.
  private named: ReadonlySet<string> = new Set()
  private over = false
  // The id of the first message of a new task, which its prompt already shows.
  private first?: string
  private following: Promise<void> = Promise.resolve()
  private idleTimer?: ReturnType<typeof setTimeout>

  constructor(private readonly spec: TaskSpec, private readonly store: TaskStore, private readonly tracker: SubagentTracker, private readonly hooks: TaskHooks) {
    const { id, driver, project, settings, resume, tools } = spec
    this.run = spec.run
    this.settings = settings
    this.ceiling = settings.permissionMode
    this.runs = new SessionRuns(driver, project, {
      threadId: id, settings, reportsIdle: true, ...(resume ? { resume } : {}), ...(tools ? { tools } : {}), onSessionId: () => {}, onSessionLost: () => this.lost(),
      onModeChanged: (permissionMode, planApproved) => this.modeReported(permissionMode, planApproved),
    }, {
      held: () => this.tasks.running(), began: () => this.began(), background: () => this.waitIdle(), ended: (outcome, unread) => this.ended(outcome, unread),
      item: (item) => this.show(unwrapUserItem(item)), removeItems: (ids) => { if (this.first && ids.includes(this.first)) this.first = undefined; tracker.removeItems(id, ids) },
      request: (asked) => {
        const item = { ...asked, subagentId: id }
        const asks = item.type === "question" && !item.answered && !this.requests.has(item.requestId)
        if (item.answered) { this.requests.delete(item.requestId); this.heard.delete(item.requestId) } else this.requests.set(item.requestId, item)
        tracker.ask(id, askedBy(this.pending))
        hooks.request(item)
        if (!item.answered && !this.endWaits() && asks && !this.stopped) hooks.asked(item.requestId)
      },
    })
  }

  get id() { return this.spec.id }
  get project() { return this.spec.project }
  get running() { return (this.runs.running && !this.quiet) || this.runs.holdsNextRun }
  get working() { return this.running && this.runs.session.busy }
  get stopping() { return this.running && this.stopped !== undefined && !this.runs.holdsNextRun }
  get pending() { return [...this.requests.values()] }
  get unheard() { return !this.stopped && this.pending.some(({ type, requestId }) => type === "question" && !this.heard.has(requestId)) }
  hear(requestId: string, reached: boolean) { if (reached && this.requests.has(requestId)) this.heard.add(requestId); else this.heard.delete(requestId) }
  get tasks() { return this.spec.tasks }
  get idle() { return this.sessionIdle && this.tasks.idle() }
  get background() { return this.runs.background }
  setAwaited(ids: readonly string[], waiting: boolean) { return this.runs.setAwaited(ids, waiting) }

  private show(item: ThreadItem) {
    if (this.spec.run === 0 && isMessage(item) && (this.first ??= item.id) === item.id) return
    this.tracker.addItems(this.id, [item], true)
  }
  /** `run` is the run the message belongs to. */
  send(text: string, mode: SendMode = "auto", ask?: OutputAsk): { readonly delivery: Delivery; readonly run: number } {
    // A run has one result, so the data is the result of a run of its own.
    const delivery = this.deliver(ask ? { text, starts: () => { this.owed = { ask } } } : { text }, ask ? "queue" : mode)
    return { delivery, run: this.run + (delivery === "queued" ? this.runs.nextRuns : 0) }
  }
  /** `about` is the run of a task that the message itself tells of. */
  private deliver(message: Message, mode: SendMode, about: readonly string[] = []): Delivery {
    const { named } = this
    this.named = new Set([...named, ...about])
    // A message the session could not take has named nothing.
    try { return this.give(message, mode) } catch (error) { this.named = named; throw error }
  }
  private give(message: Message, mode: SendMode): Delivery {
    const { text } = message
    const { runs, spec: { id, driver } } = this, turnRuns = runs.turnRuns && !this.quiet, steers = canSteer(driver, runs.session)
    if ((mode === "steer" || mode === "restart") && !turnRuns) throw new Error(`Task ${id} has no running turn that can be ${mode}ed. Send with mode "auto" or "queue" to start a new turn there.`)
    if (mode === "restart") { runs.restart(this.noted(message)); return "restarted" }
    // An agent runs a slash command only from a message of its own.
    if (mode === "steer" || (mode === "auto" && turnRuns && steers && followUpFor(text, "steer") === "steer")) {
      if (this.pending.some((asked) => asked.type === "question")) throw new Error(`Nothing was sent: task ${id} is waiting on a question, and a message cannot reach it. Read the question with task_status. Answer it with task_answer, or let the user answer it in Comet.`)
      if (!steers) throw new Error(`${driver.name} cannot take a message into the running turn of task ${id} now. Send with mode "queue" to run it after that turn.`)
      runs.steer(this.noted(message))
      return "steered"
    }
    const open = runs.running && !this.quiet && !this.stopped
    // The open run waits for the tasks under it, so it reads their news itself.
    if (open ? message.starts || (runs.holdsNextRun && !message.told) : runs.running || runs.holdsNextRun) { runs.sendNextRun(this.noted(message)); return "queued" }
    if (open) { runs.send(this.noted(message)); return "queued" }
    this.clearStop()
    // A session that could not take the message must not be used again.
    try { runs.send(this.noted(message)) } catch (error) { this.close(); throw error }
    return "started"
  }
  private noted(message: Message): Message {
    const note = this.tasks.stopNote(this.named), noted = withStopNote(message, note)
    if (noted.text !== message.text) this.named = new Set([...this.named, ...note!.runs])
    return { ...message, ...noted }
  }
  submitOutput(json: string) {
    if (!this.owed) throw new Error("This turn was not asked for an output.")
    const { ask } = this.owed
    this.owed = { ask, output: readOutput(json, ask) }
  }
  /** Takes the mode of the thread above it, if that changed. `message` says that one follows, which ends an approved plan. Waits for a change that is under way, so a message never goes ahead of it. */
  followParent({ message = false } = {}): Promise<void> {
    // The message that follows must not find the session closed.
    this.waitIdle()
    return this.takeMode(() => {
      const next = this.hooks.permissionMode()
      if (next === this.ceiling && !message) return undefined
      this.planApproved = false
      return (this.ceiling = next)
    })
  }
  /** A mode the agent went to by itself. One that is wider than the task may have is taken back. */
  private modeReported(permissionMode: PermissionMode, planApproved = false) {
    this.settings = { ...this.settings, permissionMode }
    this.planApproved ||= planApproved
    const most = () => { const ceiling = this.hooks.permissionMode(); return this.planApproved && ceiling === "plan" ? "default" : ceiling }
    // An agent or a task under it that refuses the mode refuses again at its next message, which then fails.
    if (isWider(permissionMode, most())) void this.takeMode(() => (isWider(this.settings.permissionMode, most()) ? most() : undefined)).catch(() => undefined)
    void this.tasks.followMode().catch(() => undefined)
  }
  private takeMode(wanted: () => PermissionMode | undefined): Promise<void> {
    return (this.following = this.following.catch(() => undefined).then(async () => {
      const { permissionMode: now } = this.settings, next = this.over ? undefined : wanted()
      if (!next || now === next) return
      const settings = { ...this.settings, permissionMode: next }
      try { await this.runs.session.configure(settings); this.settings = settings } catch (error) {
        // An agent may refuse to go up to the parent's mode. The task then goes on with less.
        if (this.over || !isWider(now, next)) return
        this.ceiling = undefined
        throw error
      }
    }))
  }
  /** Takes news of a task it delegated. News must not start a task again that was stopped, unless a message to go on already waits. */
  wake({ id, text }: TaskNews) {
    if (this.stopped && !this.runs.holdsNextRun) return
    const about = newsAbout(id), runs = about?.run === undefined ? [] : [runKey(about.task, about.run)]
    // A message cannot be steered into a turn that waits on a question. News the session cannot take stays untold.
    try { this.deliver({ text, told: (reached) => this.tasks.told(id, reached) }, this.pending.some((asked) => asked.type === "question") ? "queue" : "auto", runs) } catch {}
  }
  /** A task under this one ended. The halt of a stopped run ends it, not this. */
  taskEnded() { this.waitIdle(); if (!this.stopped) this.runs.settle() }
  /** Stops the tasks under it first, deepest first, also when it has no open run itself. A turn its agent then starts by itself is no run. */
  stop(cause?: StopCause) {
    const { running } = this
    // Set before its tasks stop, so the end of the last one does not end this run as completed.
    this.stopped ??= { status: "cancelled", ...(cause ? { cause } : {}) }
    // The agent's reason is about this task, not about the ones under it.
    this.tasks.stopAll(cause?.by === "user" ? { by: "user" } : undefined, true)
    if (!running) return
    this.runs.dropNextRun()
    // The agent reads none of the messages that this stop cuts or drops.
    this.named = new Set()
    this.halt()
  }
  private clearStop() { this.stopped = undefined; this.tasks.stopOver() }
  close() { if (this.running) this.stopped ??= { status: "interrupted" }; this.runs.close(); this.closed() }
  answerPermission(requestId: string, answer: PermissionAnswer) { const asked = this.requests.has(requestId); if (asked) this.runs.session.answerPermission(requestId, answer); return asked }
  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined) { const asked = this.requests.has(requestId); if (asked) this.runs.session.answerQuestion(requestId, answers); return asked }

  /** Ends when the run ends, the task asks something, the time is up or the caller gives up. `read` runs right then, so a result is never both returned and sent, or neither. A caller that gave up gets no answer, so its wait takes nothing. */
  wait<T>(ms: number, signal: AbortSignal, read: (end: WaitEnd) => T): Promise<T> {
    const { promise, resolve } = Promise.withResolvers<T>()
    const finish = (timedOut: boolean) => {
      this.waits.delete(end); clearTimeout(timer); signal.removeEventListener("abort", end)
      resolve(new Promise<T>((answer) => answer(read({ timedOut, gaveUp: signal.aborted }))))
    }
    const end = () => finish(false), timer = setTimeout(() => finish(true), ms)
    this.waits.set(end, () => !signal.aborted)
    if (signal.aborted) end(); else signal.addEventListener("abort", end, { once: true })
    return promise
  }

  /** Says whether one of them took the result or the question. */
  private endWaits() { const waits = [...this.waits], taken = waits.some(([, takes]) => takes()); for (const [end] of waits) end(); return taken }
  // A subagent the task left running would work on, and wake the task when it ends.
  private halt() {
    const { subagentIds } = this.runs
    this.runs.stop()
    if (subagentIds.length) void this.runs.session.stopTasks?.(subagentIds).catch(() => undefined)
  }
  private began() {
    this.waitIdle()
    // The session is still reporting that its turn began, so the stop waits until it is done.
    if (this.stopped) { this.quiet = true; return queueMicrotask(() => { if (this.quiet) this.halt() }) }
    const { id, modelName } = this.spec, run = ++this.run, startedAt = Date.now()
    const saved = this.store.getThreadById(id)?.task
    if (saved) this.store.updateThreadById(id, { task: { ...saved, modelName, run, startedAt } })
    this.tracker.reopen(id, { model: modelName, startedAt })
  }
  private ended(ending: RunOutcome, unread: readonly string[]) {
    this.waitIdle()
    // A message sent while the task was stopping clears the stop, but the run it stopped still reads as stopped.
    const goesOn = this.runs.holdsNextRun, { stopped } = this
    if (goesOn) this.clearStop(); else this.named = new Set()
    // A request that the end cut off is never answered. The agent can also ask in a turn it started by itself after a stop.
    this.tracker.ask(this.spec.id, undefined)
    if (this.quiet) { this.quiet = false; if (!goesOn) this.endWaits(); return }
    const { id } = this.spec, { run, owed } = this, output = owed?.output, hasOutput = output !== undefined, at = Date.now()
    this.owed = undefined
    // A run that says nothing but submits its output did what it was asked.
    const outcome: RunOutcome = hasOutput && ending.status === "failed" && !ending.error ? { status: "completed", answer: "The task submitted its output.", stopReasons: [] } : ending
    const status = stopped?.status ?? (outcome.status === "stopped" ? "cancelled" : outcome.status)
    const text = [
      ...(owed && !hasOutput ? [NO_OUTPUT] : []),
      ...(stopped?.cause ? [stopLine(stopped.cause)] : []), taskText(outcome),
      ...(unread.length ? [`Messages the task did not read before it stopped:\n${unread.map((message) => `- ${firstLine(stripPromptWrappers(message))}`).join("\n")}`] : []),
    ].join("\n\n")
    this.store.saveTaskRun(id, { run, status, summary: text, at, ...(hasOutput ? { output } : {}), ...(stopped?.cause?.by === "user" ? { stoppedBy: "user" } : {}) })
    this.tracker.end(id, SHOWN[status], at, { summary: taskWords(text) })
    this.hooks.ended({ run, status, text, hasOutput, returned: !goesOn && this.endWaits(), ...(stopped?.cause && !goesOn ? { cause: stopped.cause } : {}), leftRunning: this.background.map(({ label }) => label) })
  }
  // The drivers start a new conversation on the next message, so the session closes to keep the task from starting over.
  private lost() { this.runs.fail(`${this.spec.driver.name} could not find the task's earlier conversation, so the task cannot go on.`); this.closed() }
  // Closing the session ends its run, which starts the idle wait.
  private closed() {
    if (this.over) return
    this.over = true
    clearTimeout(this.idleTimer)
    this.tasks.close()
    this.hooks.closed()
  }
  private get sessionIdle() { return !this.runs.running && !this.runs.holdsNextRun && !this.background.length }
  // A task under it can start or end work without a word to this one, so it looks at them when the time is up.
  private waitIdle() { clearTimeout(this.idleTimer); if (!this.over && this.sessionIdle) this.idleTimer = setTimeout(() => (this.idle ? this.close() : this.waitIdle()), this.spec.idleMs) }
}

const isWider = (one: PermissionMode, other: PermissionMode) => PERMISSION_MODES.indexOf(one) > PERMISSION_MODES.indexOf(other)
const askedBy = ([asked]: readonly RunRequest[]) => (asked?.type === "question" ? asked.questions[0]?.question : asked?.tool)

const NO_OUTPUT = "The task did not submit the output it was asked for."
function stopLine(cause: StopCause) {
  if (cause.by === "agent") return `Stopped by the agent that delegated it: ${cause.reason}`
  return cause.alone ? "Stopped by the user." : "Stopped when the user stopped the thread that delegated it."
}

function taskText(outcome: RunOutcome): string {
  const report = (end: string) => ("lastAnswer" in outcome && outcome.lastAnswer ? `\n\nIts last report before it ${end}:\n\n${outcome.lastAnswer}` : "")
  if (outcome.status === "failed") return outcome.error ? `The task failed: ${outcome.error}${report("failed")}` : "The task ended without an answer."
  if (outcome.status === "stopped") return `The task was stopped before it finished.${report("was stopped")}`
  return outcome.stopReasons.length ? `${outcome.answer}\n\nIts turn was stopped after this answer:\n\n${outcome.stopReasons.join("\n\n")}` : outcome.answer
}
