import type { AgentId, Question } from "@comet/protocol"
import type { RunRequest } from "../engine/run"
import type { MirroredThreadMeta, StoredTask, StoredTaskResult, TaskRunStatus } from "../engine/store"
import type { RunningCommand } from "../engine/work"
import { MAX_EARLIER_RESULTS } from "./tools"

const NEXT = "Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left."

const NEXT_ELSEWHERE = "Another thread has this task open and gets its result. Completion does not wake this thread, so read the result with task_wait or task_status."

export interface LiveTask { readonly running: boolean; readonly working: boolean; readonly stopping: boolean; readonly pending: readonly RunRequest[]; /** It asks a question the parent's agent was not told of. */ readonly unheard: boolean; readonly background: readonly RunningCommand[] }
export interface TaskStatus {
  readonly task: string; readonly title: string; readonly agent: AgentId; readonly model: string; readonly run: number
  readonly status: "running" | TaskRunStatus; readonly workState: "working" | "waiting_for_children" | "result_available"
  readonly summary: string | null; readonly output?: unknown; readonly dir: string; readonly branch?: string
  readonly pendingQuestion?: { readonly requestId: string; readonly questions: readonly Question[] }
  readonly pendingApproval?: { readonly requestId: string; readonly summary: string }
  readonly backgroundTasks?: readonly RunningCommand[]
  /** The runs before this one whose result the parent's agent has not received. */
  readonly unreadRuns?: readonly number[]
  readonly waitTimedOut?: true; readonly next?: string
}

/** Whether Comet sends the parent a report when a run ends so. */
export const reports = (status: TaskRunStatus): status is "completed" | "failed" => status === "completed" || status === "failed"
const resultsOf = ({ earlier = [], result }: StoredTask) => (result ? [...earlier, result] : earlier)
export const resultOf = (task: StoredTask, run: number): StoredTaskResult | undefined => resultsOf(task).find((result) => result.run === run)
const isUnread = ({ status, delivered }: StoredTaskResult) => reports(status) && !delivered
const unreadRuns = (task: StoredTask) => resultsOf(task).flatMap((result) => (result.run < task.run && isUnread(result) ? [result.run] : []))
/** The results that stay once the next run ends: one the parent's agent has not received still shows as unread, and one with an `output` can still be read by its run. The task's items keep the text of every run. */
export function earlierResults(task: StoredTask): Pick<StoredTask, "earlier"> {
  const needed = resultsOf(task).filter((result) => isUnread(result) || result.output !== undefined)
  return { earlier: needed.length ? needed.slice(-MAX_EARLIER_RESULTS) : undefined }
}

/** The result of the task's latest run, once it has one. */
export function latestResult({ task }: MirroredThreadMeta): StoredTaskResult | undefined {
  return task && resultOf(task, task.run)
}

export function taskStatus(row: MirroredThreadMeta, live: LiveTask | undefined, { waitTimedOut = false, elsewhere = false } = {}): TaskStatus {
  const running = !!live?.running, result = running ? undefined : latestResult(row), pending = running ? live.pending : [], unread = unreadRuns(row.task!)
  const question = pending.find((r) => r.type === "question"), approval = pending.find((r) => r.type === "permission")
  return {
    task: row.id, title: row.title, agent: row.agent!, model: row.task!.model, run: row.task!.run,
    status: running ? "running" : (result?.status ?? "interrupted"),
    workState: !running ? "result_available" : live.working ? "working" : "waiting_for_children",
    summary: result?.summary ?? null, ...(result?.output !== undefined ? { output: result.output } : {}), dir: row.project, ...(row.branch ? { branch: row.branch } : {}),
    ...(question ? { pendingQuestion: { requestId: question.requestId, questions: question.questions } } : {}),
    ...(approval ? { pendingApproval: { requestId: approval.requestId, summary: approval.detail ? `${approval.tool}: ${approval.detail}` : approval.tool } } : {}),
    ...(live?.background.length ? { backgroundTasks: live.background } : {}),
    ...(unread.length ? { unreadRuns: unread } : {}),
    ...(waitTimedOut ? { waitTimedOut } : {}),
    // A stopped task wakes nobody.
    ...(running && !live.stopping && !pending.length ? { next: elsewhere ? NEXT_ELSEWHERE : NEXT } : {}),
  }
}

export function taskEntry(row: MirroredThreadMeta, live: LiveTask | undefined) {
  const { task, title, agent, status, workState, run, unreadRuns } = taskStatus(row, live), result = live?.running ? undefined : latestResult(row)
  return { task, title, agent, status, workState, run, ...(unreadRuns || live?.unheard || (result && !result.delivered) ? { unread: true as const } : {}) }
}
