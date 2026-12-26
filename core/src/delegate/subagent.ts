import type { EarlierSubagent, Subagent } from "@comet/protocol"
import type { LoopStore, MirroredThreadMeta, TaskRunStatus } from "../engine/store"
import { taskWords } from "./tools"

export const SHOWN: Record<TaskRunStatus, Exclude<Subagent["status"], "running">> = { completed: "completed", failed: "failed", cancelled: "stopped", interrupted: "stopped" }

/** The subagents that show these tasks between their runs. `top` is the thread at the top, which is no subagent. */
export function savedSubagents(store: LoopStore, rows: readonly MirroredThreadMeta[], top?: string): EarlierSubagent[] {
  const ids = rows.map(({ id }) => id), ends = store.latestTaskEnds(ids), uses = store.toolUses(ids)
  return rows.map((row) => {
    const { id, title, agent, project, branch, parentThreadId: parentId } = row, { model, modelName = model, effort, role, startedAt } = row.task!, end = ends.get(id)
    return {
      id, ...(parentId && parentId !== top ? { parentId } : {}), description: title, agent: agent!, model: modelName,
      ...(effort ? { effort } : {}), ...(role ? { role } : {}),
      // Only a task with a worktree of its own has a branch.
      ...(branch ? { dir: project, branch } : {}),
      status: SHOWN[end?.status ?? "interrupted"], background: false, startedAt, ...(end ? { endedAt: end.at, summary: taskWords(end.summary) } : {}), toolUses: uses.get(id) ?? 0,
    }
  })
}

/** One of them in full, with the items it showed while it was live. */
export function savedSubagent(store: LoopStore, row: MirroredThreadMeta, top?: string): Subagent {
  const items = store.getItemsById(row.id), prompt = row.task!.prompt ?? items.find((item) => item.type === "user")?.text
  return { ...savedSubagents(store, [row], top)[0]!, ...(prompt !== undefined ? { prompt } : {}), items: items.filter(({ type }) => type !== "user") }
}
