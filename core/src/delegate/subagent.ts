import type { Subagent, SubagentMeta } from "@comet/protocol"
import type { Agents } from "../engine/registry"
import type { MirroredThreadMeta, TaskRunStatus } from "../engine/store"
import { taskResults } from "./status"
import { taskWords } from "./tools"

export const SHOWN: Record<TaskRunStatus, Exclude<Subagent["status"], "running">> = { completed: "completed", failed: "failed", cancelled: "stopped", interrupted: "stopped" }

/** The subagents that show these tasks between their runs. `top` is the thread at the top, which is no subagent. */
export function savedSubagents({ store, info }: Pick<Agents, "store" | "info">, rows: readonly MirroredThreadMeta[], top?: string): SubagentMeta[] {
  const results = taskResults(store, rows), work = store.taskWork(rows.map(({ id }) => id))
  return rows.map((row) => {
    const { id, title, agent, project, branch, parentThreadId: parentId } = row, { model, effort, role, startedAt } = row.task!, { result } = results(row), { prompt, toolUses } = work.get(id)!
    const listed = info(agent!)?.models.find(({ value }) => value === model)
    return {
      id, ...(parentId && parentId !== top ? { parentId } : {}), description: title, agent: agent!, model: listed?.runs ?? listed?.label ?? model,
      ...(effort ? { effort } : {}), ...(role ? { role } : {}),
      // Only a task with a worktree of its own has a branch.
      ...(branch ? { dir: project, branch } : {}),
      status: SHOWN[result?.status ?? "interrupted"], background: false, startedAt, ...(result ? { endedAt: result.at, summary: taskWords(result.summary) } : {}), toolUses, ...(prompt ? { prompt } : {}),
    }
  })
}
