import type { EarlierSubagent, Subagent } from "@comet/protocol"
import type { LoopStore, MirroredThreadMeta, TaskRunStatus } from "../engine/store"
import { taskResults } from "./status"
import { taskWords } from "./tools"

export const SHOWN: Record<TaskRunStatus, Exclude<Subagent["status"], "running">> = { completed: "completed", failed: "failed", cancelled: "stopped", interrupted: "stopped" }

/** The subagents that show these tasks between their runs. `top` is the thread at the top, which is no subagent. */
export function savedSubagents(store: LoopStore, rows: readonly MirroredThreadMeta[], top?: string): EarlierSubagent[] {
  const results = taskResults(store, rows), uses = store.toolUses(rows.map(({ id }) => id))
  return rows.map((row) => {
    const { id, title, agent, project, branch, parentThreadId: parentId } = row, { model, modelName = model, effort, role, startedAt } = row.task!, { result } = results(row)
    return {
      id, ...(parentId && parentId !== top ? { parentId } : {}), description: title, agent: agent!, model: modelName,
      ...(effort ? { effort } : {}), ...(role ? { role } : {}),
      // Only a task with a worktree of its own has a branch.
      ...(branch ? { dir: project, branch } : {}),
      status: SHOWN[result?.status ?? "interrupted"], background: false, startedAt, ...(result ? { endedAt: result.at, summary: taskWords(result.summary) } : {}), toolUses: uses.get(id) ?? 0,
    }
  })
}

/** One of them in full, with the items it showed while it was live. */
export function savedSubagent(store: LoopStore, row: MirroredThreadMeta, top?: string): Subagent {
  const items = store.getItemsById(row.id), asked = items.find((item) => item.type === "user")
  return { ...savedSubagents(store, [row], top)[0]!, ...(asked ? { prompt: asked.text } : {}), items: items.filter(({ type }) => type !== "user") }
}
