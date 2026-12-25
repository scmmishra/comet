import type { PermissionAnswer, RunSettings, ThreadItem } from "@comet/protocol"
import type { Driver } from "../engine/driver"
import { SessionRuns, type RunOutcome } from "../engine/run"
import type { LoopStore, StoredTask, TaskRunStatus } from "../engine/store"
import type { SubagentTracker } from "../engine/subagents"
import { taskWords } from "./tools"

export interface TaskSpec {
  readonly id: string; readonly saved: StoredTask; readonly driver: Driver; readonly project: string; readonly settings: RunSettings
  readonly title: string; readonly modelName: string; readonly prompt: string
}
export interface RunReport { readonly run: number; readonly status: TaskRunStatus; readonly text: string; readonly stopped: boolean }
export interface TaskHooks { readonly request: (item: ThreadItem) => void; readonly ended: (report: RunReport) => void }

/** A task gets no Comet tools, so it cannot hand its work on. */
export class DelegatedTask {
  private readonly runs: SessionRuns
  private readonly requests = new Map<string, ThreadItem>()
  private saved: StoredTask
  private stopStatus?: "cancelled" | "interrupted"

  constructor(private readonly spec: TaskSpec, private readonly store: Pick<LoopStore, "updateThreadById">, private readonly tracker: SubagentTracker, private readonly hooks: TaskHooks) {
    const { id, driver, project, settings } = spec
    this.saved = spec.saved
    this.runs = new SessionRuns(driver, project, { threadId: id, settings, reportsIdle: true, onSessionId: () => {}, onSessionLost: () => this.lost() }, {
      began: () => this.began(), ended: (outcome) => this.ended(outcome),
      item: (item) => tracker.addItems(id, [item], true), removeItems: (ids) => tracker.removeItems(id, ids),
      request: (item) => { if (item.answered) this.requests.delete(item.requestId); else this.requests.set(item.requestId, item); hooks.request(item) },
    })
  }

  get running() { return this.runs.running }
  get stopping() { return this.stopStatus !== undefined }
  get pending() { return [...this.requests.values()] }

  send(text: string) { this.runs.send(text) }
  // A subagent the task left running would work on, and wake the task when it ends.
  stop() {
    if (!this.running) return
    this.stopStatus = "cancelled"
    const { subagentIds } = this.runs
    this.runs.stop()
    if (subagentIds.length) void this.runs.session.stopTasks?.(subagentIds).catch(() => undefined)
  }
  close() { if (this.running) this.stopStatus ??= "interrupted"; this.runs.close() }
  answerPermission(requestId: string, answer: PermissionAnswer) { const asked = this.requests.has(requestId); if (asked) this.runs.session.answerPermission(requestId, answer); return asked }
  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined) { const asked = this.requests.has(requestId); if (asked) this.runs.session.answerQuestion(requestId, answers); return asked }
  markDelivered() { if (this.saved.result) this.save({ ...this.saved, result: { ...this.saved.result, delivered: true } }) }

  private save(task: StoredTask) { this.saved = task; this.store.updateThreadById(this.spec.id, { task }) }
  private began() {
    const { id, title, settings, modelName, prompt } = this.spec
    this.stopStatus = undefined
    this.save({ ...this.saved, run: this.saved.run + 1 })
    if (!this.tracker.reopen(id)) this.tracker.open(id, { description: title, agent: settings.agent, model: modelName, background: false, prompt })
  }
  private ended(outcome: RunOutcome) {
    const { run } = this.saved, text = taskText(outcome), at = Date.now()
    const status = outcome.status === "stopped" ? (this.stopStatus ?? "cancelled") : outcome.status
    this.save({ ...this.saved, result: { run, status, summary: text, at } })
    this.tracker.end(this.spec.id, outcome.status, at, { summary: taskWords(text) })
    // A run that reported an error and was then stopped ends as failed, so its status cannot say it was stopped.
    this.hooks.ended({ run, status, text, stopped: this.stopping || outcome.status === "stopped" })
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
