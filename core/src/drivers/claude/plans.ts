import type { PlanItem } from "../../engine/steps"

const STATUSES: Readonly<Record<string, PlanItem["status"]>> = { pending: "pending", in_progress: "inProgress", completed: "completed" }
const TODO_WRITE = "TodoWrite"
const TASK_TOOLS = new Set(["TaskCreate", "TaskUpdate", "TaskList"])
const CREATED = /^Task #(\S+) created successfully: (.+)$/s

export type PlanResult = { readonly text: string; readonly structured?: unknown; readonly isError: boolean }

export const isPlanTool = (name: string) => name === TODO_WRITE || TASK_TOOLS.has(name)

export class ClaudePlan {
  private tasks = new Map<string, PlanItem>()

  after(tool: string, input: Record<string, unknown>, result: PlanResult): readonly PlanItem[] | undefined {
    if (result.isError) return undefined
    if (tool === TODO_WRITE) return Array.isArray(input.todos) ? input.todos.flatMap((todo) => planItem(field(todo, "content"), field(todo, "status"))) : undefined
    const tasks = this.changed(tool, input, result)
    if (!tasks) return undefined
    this.tasks = tasks
    return [...tasks.values()]
  }

  private changed(tool: string, input: Record<string, unknown>, { text, structured }: PlanResult): Map<string, PlanItem> | undefined {
    if (tool === "TaskList") {
      const listed = field(structured, "tasks")
      if (!Array.isArray(listed)) return undefined
      return new Map(listed.flatMap((task) => {
        const id = words(field(task, "id"))
        return id ? planItem(field(task, "subject"), field(task, "status")).map((item) => [id, item] as const) : []
      }))
    }
    if (tool === "TaskCreate") {
      const made = field(structured, "task")
      const fromText = CREATED.exec(text)
      const id = words(field(made, "id")) ?? fromText?.[1]
      const subject = words(field(made, "subject")) ?? fromText?.[2]?.trim() ?? words(input.subject)
      return id && subject ? new Map(this.tasks).set(id, { step: subject, status: "pending" }) : undefined
    }
    const id = words(input.taskId)
    const task = id ? this.tasks.get(id) : undefined
    if (tool !== "TaskUpdate" || !id || !task) return undefined
    const next = new Map(this.tasks)
    if (input.status === "deleted") next.delete(id)
    else next.set(id, { step: words(input.subject) ?? task.step, status: STATUSES[String(input.status)] ?? task.status })
    return next
  }
}

function planItem(step: unknown, status: unknown): PlanItem[] {
  const text = words(step)
  const known = typeof status === "string" && Object.hasOwn(STATUSES, status) ? STATUSES[status] : undefined
  return text && known ? [{ step: text, status: known }] : []
}

const field = (value: unknown, key: string): unknown => (typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined)

const words = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined)
