import type { PermissionAnswer, RunSettings, Subagent, ThreadItem } from "@comet/protocol"
import type { Driver } from "../engine/driver"
import { SessionRuns, type RunOutcome, type RunRequest } from "../engine/run"
import type { LoopStore, StoredTask, TaskRunStatus } from "../engine/store"
import type { SubagentTracker } from "../engine/subagents"
import type { LiveTask } from "./status"
import { taskWords } from "./tools"

export interface TaskSpec {
  readonly id: string; readonly run: number; readonly driver: Driver; readonly project: string; readonly settings: RunSettings
  readonly title: string; readonly modelName: string; readonly prompt: string
}
/** `returned` says that a wait took the result. */
export interface RunReport { readonly run: number; readonly status: TaskRunStatus; readonly text: string; readonly returned: boolean }
export interface TaskHooks { readonly request: (item: ThreadItem) => void; readonly ended: (report: RunReport) => void }

const SHOWN: Record<TaskRunStatus, Exclude<Subagent["status"], "running">> = { completed: "completed", failed: "failed", cancelled: "stopped", interrupted: "stopped" }

type TaskStore = Pick<LoopStore, "getThreadById" | "updateThreadById">

function saveTask(store: TaskStore, id: string, patch: (task: StoredTask) => Partial<StoredTask>) {
  const task = store.getThreadById(id)?.task
  if (task) store.updateThreadById(id, { task: { ...task, ...patch(task) } })
}
export const markDelivered = (store: TaskStore, id: string) => saveTask(store, id, ({ result }) => (result ? { result: { ...result, delivered: true } } : {}))

/** A task gets no Comet tools, so it cannot hand its work on. */
export class DelegatedTask implements LiveTask {
  private readonly runs: SessionRuns
  private readonly requests = new Map<string, RunRequest>()
  private readonly waits = new Set<() => void>()
  private run: number
  // Outlives the run it stopped, until the next message to the task. Meanwhile a turn the agent starts by itself is stopped, and is no run.
  private stopped?: { readonly status: "cancelled" | "interrupted"; readonly reason?: string }
  private quiet = false

  constructor(private readonly spec: TaskSpec, private readonly store: TaskStore, private readonly tracker: SubagentTracker, private readonly hooks: TaskHooks) {
    const { id, driver, project, settings } = spec
    this.run = spec.run
    this.runs = new SessionRuns(driver, project, { threadId: id, settings, reportsIdle: true, onSessionId: () => {}, onSessionLost: () => this.lost() }, {
      began: () => this.began(), ended: (outcome) => this.ended(outcome),
      item: (item) => tracker.addItems(id, [item], true), removeItems: (ids) => tracker.removeItems(id, ids),
      request: (item) => {
        if (item.answered) this.requests.delete(item.requestId); else this.requests.set(item.requestId, item)
        hooks.request(item)
        if (!item.answered) this.endWaits()
      },
    })
  }

  get running() { return this.runs.running && !this.quiet }
  get working() { return this.running && this.runs.session.busy }
  get stopping() { return this.running && this.stopped !== undefined }
  get awaited() { return this.waits.size > 0 }
  get pending() { return [...this.requests.values()] }

  send(text: string) { this.stopped = undefined; this.runs.send(text) }
  stop(reason?: string) {
    if (!this.running) return
    this.stopped ??= { status: "cancelled", ...(reason ? { reason } : {}) }
    this.halt()
  }
  close() { if (this.running) this.stopped ??= { status: "interrupted" }; this.runs.close() }
  answerPermission(requestId: string, answer: PermissionAnswer) { const asked = this.requests.has(requestId); if (asked) this.runs.session.answerPermission(requestId, answer); return asked }
  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined) { const asked = this.requests.has(requestId); if (asked) this.runs.session.answerQuestion(requestId, answers); return asked }

  /** Ends when the run ends, the task asks something, the time is up or the caller gives up. `read` runs right then, so a result is never both returned and sent, or neither. */
  wait<T>(ms: number, signal: AbortSignal, read: (timedOut: boolean) => T): Promise<T> {
    const { promise, resolve } = Promise.withResolvers<T>()
    const finish = (timedOut: boolean) => {
      this.waits.delete(end); clearTimeout(timer); signal.removeEventListener("abort", end)
      resolve(new Promise<T>((answer) => answer(read(timedOut))))
    }
    const end = () => finish(false), timer = setTimeout(() => finish(true), ms)
    this.waits.add(end)
    if (signal.aborted) end(); else signal.addEventListener("abort", end, { once: true })
    return promise
  }

  private endWaits() { const waited = this.awaited; for (const end of [...this.waits]) end(); return waited }
  // A subagent the task left running would work on, and wake the task when it ends.
  private halt() {
    const { subagentIds } = this.runs
    this.runs.stop()
    if (subagentIds.length) void this.runs.session.stopTasks?.(subagentIds).catch(() => undefined)
  }
  private began() {
    // The session is still reporting that its turn began, so the stop waits until it is done.
    if (this.stopped) { this.quiet = true; return queueMicrotask(() => { if (this.quiet) this.halt() }) }
    const { id, title, settings, modelName, prompt } = this.spec, run = ++this.run
    saveTask(this.store, id, () => ({ run }))
    if (!this.tracker.reopen(id)) this.tracker.open(id, { description: title, agent: settings.agent, model: modelName, background: false, prompt })
  }
  private ended(outcome: RunOutcome) {
    if (this.quiet) { this.quiet = false; return }
    const { id } = this.spec, { run, stopped } = this, at = Date.now()
    const status = stopped?.status ?? (outcome.status === "stopped" ? "cancelled" : outcome.status)
    const text = stopped?.reason ? `Stopped by the agent that delegated it: ${stopped.reason}\n\n${taskText(outcome)}` : taskText(outcome)
    saveTask(this.store, id, () => ({ result: { run, status, summary: text, at } }))
    this.tracker.end(id, SHOWN[status], at, { summary: taskWords(text) })
    this.hooks.ended({ run, status, text, returned: this.endWaits() })
  }
  // The drivers start a new conversation on the next message, so the session closes to keep the task from starting over.
  private lost() { this.runs.fail(`${this.spec.driver.name} could not find the task's earlier conversation, so the task cannot go on.`); this.runs.close() }
}

function taskText(outcome: RunOutcome): string {
  const report = (end: string) => ("lastAnswer" in outcome && outcome.lastAnswer ? `\n\nIts last report before it ${end}:\n\n${outcome.lastAnswer}` : "")
  if (outcome.status === "failed") return outcome.error ? `The task failed: ${outcome.error}${report("failed")}` : "The task ended without an answer."
  if (outcome.status === "stopped") return `The task was stopped before it finished.${report("was stopped")}`
  return outcome.stopReasons.length ? `${outcome.answer}\n\nIts turn was stopped after this answer:\n\n${outcome.stopReasons.join("\n\n")}` : outcome.answer
}
