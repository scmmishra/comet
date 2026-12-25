import type { AgentId, Question } from "@comet/protocol"
import type { RunRequest } from "../engine/run"
import type { MirroredThreadMeta, StoredTaskResult, TaskRunStatus } from "../engine/store"
import type { RunningCommand } from "../engine/work"

const NEXT = "Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left."

const NEXT_ELSEWHERE = "Another thread has this task open and gets its result. Completion does not wake this thread, so read the result with task_wait or task_status."

export interface LiveTask { readonly running: boolean; readonly working: boolean; readonly stopping: boolean; readonly pending: readonly RunRequest[]; readonly background: readonly RunningCommand[] }
export interface TaskStatus {
  readonly task: string; readonly title: string; readonly agent: AgentId; readonly model: string; readonly run: number
  readonly status: "running" | TaskRunStatus; readonly workState: "working" | "waiting_for_children" | "result_available"
  readonly summary: string | null; readonly output?: unknown; readonly dir: string; readonly branch?: string
  readonly pendingQuestion?: { readonly requestId: string; readonly questions: readonly Question[] }
  readonly pendingApproval?: { readonly requestId: string; readonly summary: string }
  readonly backgroundTasks?: readonly RunningCommand[]
  readonly waitTimedOut?: true; readonly next?: string
}

/** The result of the task's latest run, once it has one. */
export function latestResult({ task }: MirroredThreadMeta): StoredTaskResult | undefined {
  return task?.result?.run === task?.run ? task?.result : undefined
}

export function taskStatus(row: MirroredThreadMeta, live: LiveTask | undefined, { waitTimedOut = false, elsewhere = false } = {}): TaskStatus {
  const running = !!live?.running, result = running ? undefined : latestResult(row), pending = running ? live.pending : []
  const question = pending.find((r) => r.type === "question"), approval = pending.find((r) => r.type === "permission")
  return {
    task: row.id, title: row.title, agent: row.agent!, model: row.task!.model, run: row.task!.run,
    status: running ? "running" : (result?.status ?? "interrupted"),
    workState: !running ? "result_available" : live.working ? "working" : "waiting_for_children",
    summary: result?.summary ?? null, ...(result?.output !== undefined ? { output: result.output } : {}), dir: row.project, ...(row.branch ? { branch: row.branch } : {}),
    ...(question ? { pendingQuestion: { requestId: question.requestId, questions: question.questions } } : {}),
    ...(approval ? { pendingApproval: { requestId: approval.requestId, summary: approval.detail ? `${approval.tool}: ${approval.detail}` : approval.tool } } : {}),
    ...(live?.background.length ? { backgroundTasks: live.background } : {}),
    ...(waitTimedOut ? { waitTimedOut } : {}),
    // A stopped task wakes nobody.
    ...(running && !live.stopping && !pending.length ? { next: elsewhere ? NEXT_ELSEWHERE : NEXT } : {}),
  }
}

export function taskEntry(row: MirroredThreadMeta, live: LiveTask | undefined) {
  const { task, title, agent, status, workState, run } = taskStatus(row, live), result = live?.running ? undefined : latestResult(row)
  return { task, title, agent, status, workState, run, ...(result && !result.delivered ? { unread: true as const } : {}) }
}
