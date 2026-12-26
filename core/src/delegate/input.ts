import { isRecord } from "../platform/text"
import { readOutputSchema } from "./output"
import { DEFAULT_READ_CHARS, DEFAULT_READ_ITEMS, DEFAULT_WAIT_MS, ISOLATIONS, MAX_AWAITED_IDS, MAX_READ_CHARS, MAX_READ_ITEMS, MAX_REASON_CHARS, MAX_WAIT_MS, MODES, READ_VIEWS, ROLES, SEND_MODES, taskWords } from "./tools"

type Input = Record<string, unknown>

// An agent may send an empty string or null for a field it leaves out.
function text(input: Input, field: string): string | undefined {
  const value = input[field] ?? ""
  if (typeof value !== "string") throw new Error(`\`${field}\` must be a string.`)
  return value.trim() || undefined
}
function oneOf<T extends string>(input: Input, field: string, allowed: readonly T[]): T | undefined {
  const value = input[field] ?? ""
  if (value === "") return undefined
  const found = allowed.find((option) => option === value)
  if (!found) throw new Error(`\`${field}\` must be one of: ${allowed.join(", ")}.`)
  return found
}
function whole(input: Input, field: string, unit = ""): number | undefined {
  const value = input[field] ?? undefined
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new Error(`\`${field}\` must be a whole number${unit}, 1 or more.`)
  return value
}
const waitMs = (input: Input) => Math.min(whole(input, "timeoutMs", " of milliseconds") ?? DEFAULT_WAIT_MS, MAX_WAIT_MS)
function taskId(input: Input): string {
  const id = text(input, "task")
  if (!id) throw new Error("`task` must be the id of a task. Call task_status without `task` to see this thread's tasks.")
  return id
}

export type DelegateInput = ReturnType<typeof readDelegate>
export function readDelegate(input: Input) {
  const task = text(input, "task")
  if (!task) throw new Error("`task` says what the agent should do. It cannot be empty.")
  return {
    task, agent: text(input, "agent"), model: text(input, "model"), effort: text(input, "effort"), title: text(input, "title") ?? taskWords(task),
    role: oneOf(input, "role", ROLES), mode: oneOf(input, "mode", MODES) ?? "async", timeoutMs: waitMs(input), clientRequestId: text(input, "clientRequestId"),
    isolation: oneOf(input, "isolation", ISOLATIONS) ?? "shared", outputSchema: readOutputSchema(input.outputSchema),
  }
}
export function readStatus(input: Input) {
  const run = whole(input, "run")
  return run === undefined ? { task: text(input, "task") } : { task: taskId(input), run }
}
export const readWait = (input: Input) => ({ task: taskId(input), timeoutMs: waitMs(input) })
export function readSend(input: Input) {
  if (!text(input, "message")) throw new Error("`message` says what to tell the task. It cannot be empty.")
  return { task: taskId(input), message: input.message as string, mode: oneOf(input, "mode", SEND_MODES) ?? "auto", clientRequestId: text(input, "clientRequestId"), outputSchema: readOutputSchema(input.outputSchema) }
}
export type ReadInput = ReturnType<typeof readRead>
export const readRead = (input: Input) => ({
  task: taskId(input), view: oneOf(input, "view", READ_VIEWS) ?? "messages", before: whole(input, "before"),
  limit: Math.min(whole(input, "limit") ?? DEFAULT_READ_ITEMS, MAX_READ_ITEMS), chars: Math.min(whole(input, "chars") ?? DEFAULT_READ_CHARS, MAX_READ_CHARS),
})
export function readAnswer(input: Input) {
  const task = taskId(input), requestId = text(input, "requestId"), { answers } = input
  if (!requestId) throw new Error("`requestId` must be the id of a pending question. Read it with task_status.")
  if (!isRecord(answers)) throw new Error("`answers` must be an object with one answer for each question.")
  return {
    task, requestId, answers: Object.fromEntries(Object.entries(answers).map(([key, answer]) => {
      if (typeof answer !== "string" || !answer.trim()) throw new Error(`The answer to "${key}" must be a string that is not empty.`)
      return [key, answer.trim()]
    })),
  }
}
export function readCancel(input: Input) {
  const reason = text(input, "reason")
  if (reason && reason.length > MAX_REASON_CHARS) throw new Error(`\`reason\` takes ${MAX_REASON_CHARS} characters at most.`)
  return { task: taskId(input), reason }
}
export function readSubmit({ json }: Input) {
  if (typeof json !== "string") throw new Error("`json` must be a string of JSON text.")
  return json
}
export function readBackgroundWait({ taskIds, waiting }: Input) {
  if (!Array.isArray(taskIds) || !taskIds.length || taskIds.length > MAX_AWAITED_IDS || !taskIds.every((id) => typeof id === "string" && id.trim())) throw new Error(`\`taskIds\` must be a list of 1 to ${MAX_AWAITED_IDS} ids of background commands.`)
  if (typeof (waiting ?? true) !== "boolean") throw new Error("`waiting` must be true or false.")
  return { taskIds: [...new Set(taskIds.map((id: string) => id.trim()))], waiting: waiting !== false }
}
