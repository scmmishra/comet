import type { EarlierSubagent, Subagent, ThreadItem } from "@comet/protocol"
import { unwrapUserItem } from "../engine/handoff"
import type { LoopStore, MirroredThreadMeta, TaskRunStatus } from "../engine/store"
import { taskWords } from "./tools"

export const SHOWN: Record<TaskRunStatus, Exclude<Subagent["status"], "running">> = { completed: "completed", failed: "failed", cancelled: "stopped", interrupted: "stopped" }

/** The subagents that show these tasks between their runs. `top` is the thread at the top, which is no subagent. */
function betweenRuns(store: LoopStore, rows: readonly MirroredThreadMeta[], top?: string): EarlierSubagent[] {
  const work = store.taskWork(rows.map(({ id }) => id))
  return rows.map((row) => {
    const { id, title, agent, project, branch, parentThreadId } = row, { model, modelName = model, effort, role, startedAt, startedBy } = row.task!, parentId = parentThreadId === top ? startedBy : parentThreadId, { toolUses, ...end } = work.get(id)!
    return {
      id, ...(parentId ? { parentId } : {}), description: title, agent: agent!, model: modelName,
      ...(effort ? { effort } : {}), ...(role ? { role } : {}),
      // Only a task with a worktree of its own has a branch.
      ...(branch ? { dir: project, branch } : {}),
      status: SHOWN[end.status ?? "interrupted"], background: false, startedAt, ...(end.status ? { endedAt: end.at, summary: taskWords(end.summary) } : {}), toolUses,
    }
  })
}

/** A message to the task's agent. The first one shows as the prompt, and the others among its steps. */
export const isMessage = (item: ThreadItem): item is Extract<ThreadItem, { type: "user" }> => item.type === "user" && !item.task && !item.selfStarted

/** One of them in full, with the items it showed while it was live. */
export function savedSubagent(store: LoopStore, row: MirroredThreadMeta, top?: string): Subagent {
  const items = store.getItemsById(row.id).map(unwrapUserItem), first = items.find(isMessage), prompt = row.task!.prompt ?? first?.text
  return { ...betweenRuns(store, [row], top)[0]!, ...(prompt !== undefined ? { prompt } : {}), items: items.filter((item) => item !== first) }
}

/** The tasks under a thread at any depth. */
export const savedSubagents = (store: LoopStore, threadId: string) => betweenRuns(store, store.tasksUnder(threadId), threadId)
/** Those of them with these ids, in full. */
export function savedInFull(store: LoopStore, threadId: string, ids: readonly string[]): Subagent[] {
  const rows = new Map(store.tasksUnder(threadId).map((row) => [row.id, row]))
  return ids.flatMap((id) => { const row = rows.get(id); return row ? [savedSubagent(store, row, threadId)] : [] })
}
