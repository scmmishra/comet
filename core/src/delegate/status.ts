import type { AgentId, Question } from "@comet/protocol"
import type { RunRequest } from "../engine/run"
import type { LoopStore, MirroredThreadMeta, StoredTaskResult, TaskRunStatus } from "../engine/store"
import type { RunningCommand } from "../engine/work"
import { isRecord } from "../platform/text"

const NEXT = "Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left."
const SUBAGENT_NEXT = "Comet cannot wake a subagent. Do your other work first, then call task_wait until the task ends. If you finish before that, the main agent gets the result."
/** An answer as a subagent of the thread's own agent reads it. */
export const forSubagent = (answer: unknown) => (isRecord(answer) && answer.next === NEXT ? { ...answer, next: SUBAGENT_NEXT } : answer)

export interface LiveTask { readonly running: boolean; readonly working: boolean; readonly stopping: boolean; readonly pending: readonly RunRequest[]; /** It asks a question the parent's agent was not told of. */ readonly unheard: boolean; readonly background: readonly RunningCommand[] }
export interface TaskStatus {
  readonly task: string; readonly title: string; readonly agent: AgentId; readonly model: string; readonly run: number
  readonly status: "running" | TaskRunStatus; readonly workState: "working" | "waiting_for_children" | "result_available"
  readonly summary: string | null; readonly output?: unknown; readonly dir: string; readonly branch?: string
  readonly pendingQuestions?: readonly { readonly requestId: string; readonly questions: readonly Question[] }[]
  readonly pendingApproval?: { readonly requestId: string; readonly summary: string }
  readonly backgroundTasks?: readonly RunningCommand[]
  readonly unreadRuns?: readonly number[]
  readonly waitTimedOut?: true; readonly next?: string
}
/** The saved results a status shows. */
export interface TaskResults { /** That of the latest run, once it has one. */ readonly result?: StoredTaskResult; /** The runs before it whose result the parent's agent has not received. */ readonly unread: readonly number[] }

/** Whether Comet sends the parent a report when a run ends so. */
export const reports = (status: TaskRunStatus): status is "completed" | "failed" => status === "completed" || status === "failed"

export function taskResults(store: Pick<LoopStore, "latestTaskRuns" | "undeliveredTaskRuns">, rows: readonly MirroredThreadMeta[]): (row: MirroredThreadMeta) => TaskResults {
  const ids = rows.map(({ id }) => id), latest = store.latestTaskRuns(ids), undelivered = store.undeliveredTaskRuns(ids)
  return ({ id, task }) => {
    const { run } = task!, result = latest.get(id)
    return { ...(result?.run === run ? { result } : {}), unread: (undelivered.get(id) ?? []).flatMap((earlier) => (earlier.run < run && reports(earlier.status) ? [earlier.run] : [])) }
  }
}

export function taskStatus(row: MirroredThreadMeta, { result: latest, unread }: TaskResults, live: LiveTask | undefined, { waitTimedOut = false } = {}): TaskStatus {
  const running = !!live?.running, result = running ? undefined : latest, pending = running ? live.pending : []
  const asked = pending.flatMap((r) => (r.type === "question" ? [{ requestId: r.requestId, questions: r.questions }] : [])), approval = pending.find((r) => r.type === "permission")
  return {
    task: row.id, title: row.title, agent: row.agent!, model: row.task!.model, run: row.task!.run,
    status: running ? "running" : (result?.status ?? "interrupted"),
    workState: !running ? "result_available" : live.working ? "working" : "waiting_for_children",
    summary: result?.summary ?? null, ...(result?.output !== undefined ? { output: result.output } : {}), dir: row.project, ...(row.branch ? { branch: row.branch } : {}),
    ...(asked.length ? { pendingQuestions: asked } : {}),
    ...(approval ? { pendingApproval: { requestId: approval.requestId, summary: approval.detail ? `${approval.tool}: ${approval.detail}` : approval.tool } } : {}),
    ...(live?.background.length ? { backgroundTasks: live.background } : {}),
    ...(unread.length ? { unreadRuns: unread } : {}),
    ...(waitTimedOut ? { waitTimedOut } : {}),
    // A stopped task wakes nobody.
    ...(running && !live.stopping && !pending.length ? { next: NEXT } : {}),
  }
}

export function taskEntry(row: MirroredThreadMeta, results: TaskResults, live: LiveTask | undefined) {
  const { task, title, agent, status, workState, run, unreadRuns } = taskStatus(row, results, live), result = live?.running ? undefined : results.result
  return { task, title, agent, status, workState, run, ...(unreadRuns || live?.unheard || (result && !result.delivered) ? { unread: true as const } : {}) }
}
