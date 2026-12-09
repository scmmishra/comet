import type { PlanItem } from "../../engine/steps"

/** Claude Code's statuses of a todo or a task, as a plan's. */
const STATUSES: Readonly<Record<string, PlanItem["status"]>> = { pending: "pending", in_progress: "inProgress", completed: "completed" }
/** The tool that sets Claude's whole todo list. */
const TODO_WRITE = "TodoWrite"
/** Claude Code's tools that make, change and read its task list, one task at a time. */
const TASK_TOOLS = new Set(["TaskCreate", "TaskUpdate", "TaskList"])
/** How Claude Code says it made a task, in the text a stored transcript keeps, after T3 Code. */
const CREATED = /^Task #(\S+) created successfully: (.+)$/s

/** What a call of one of the plan's tools ended with. `structured` is the result a live message adds to the text. */
export type PlanResult = { readonly text: string; readonly structured?: unknown; readonly isError: boolean }

/** Whether a tool sets or changes Claude's plan, so its call shows the plan. */
export const isPlanTool = (name: string) => name === TODO_WRITE || TASK_TOOLS.has(name)

/**
 * Claude's plan as one thread follows it, after T3 Code: the todo list a TodoWrite call sets, and the task list
 * Claude Code's task tools change. Claude Code keeps the task list for the session, so a task made before
 * this thread was read is unknown, and a change to it shows as the tool's own text.
 */
export class ClaudePlan {
  private tasks = new Map<string, PlanItem>()

  /** The plan a call left, or undefined when it failed or changed nothing Comet can show. */
  after(tool: string, input: Record<string, unknown>, result: PlanResult): readonly PlanItem[] | undefined {
    if (result.isError) return undefined
    if (tool === TODO_WRITE) return Array.isArray(input.todos) ? input.todos.flatMap((todo) => planItem(field(todo, "content"), field(todo, "status"))) : undefined
    const tasks = this.changed(tool, input, result)
    if (!tasks) return undefined
    this.tasks = tasks
    return [...tasks.values()]
  }

  /** The task list after a call of a task tool, or undefined when Comet cannot tell what it changed. */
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

/** A todo or a task as an item of the plan. One with no text, or a status Claude Code does not use, is left out. */
function planItem(step: unknown, status: unknown): PlanItem[] {
  const text = words(step)
  const known = typeof status === "string" && Object.hasOwn(STATUSES, status) ? STATUSES[status] : undefined
  return text && known ? [{ step: text, status: known }] : []
}

const field = (value: unknown, key: string): unknown => (typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined)

/** A string with words in it, trimmed, else undefined. */
const words = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined)
