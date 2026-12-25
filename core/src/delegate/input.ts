import { DEFAULT_WAIT_MS, MAX_REASON_CHARS, MAX_WAIT_MS, MODES, ROLES, SEND_MODES } from "./tools"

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
function waitMs(input: Input): number {
  const value = input.timeoutMs ?? DEFAULT_WAIT_MS
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new Error("`timeoutMs` must be a whole number of milliseconds, 1 or more.")
  return Math.min(value, MAX_WAIT_MS)
}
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
    task, agent: text(input, "agent"), model: text(input, "model"), effort: text(input, "effort"), title: text(input, "title"),
    role: oneOf(input, "role", ROLES), mode: oneOf(input, "mode", MODES) ?? "async", timeoutMs: waitMs(input), clientRequestId: text(input, "clientRequestId"),
  }
}
export const readStatus = (input: Input) => ({ task: text(input, "task") })
export const readWait = (input: Input) => ({ task: taskId(input), timeoutMs: waitMs(input) })
export function readSend(input: Input) {
  if (!text(input, "message")) throw new Error("`message` says what to tell the task. It cannot be empty.")
  return { task: taskId(input), message: input.message as string, mode: oneOf(input, "mode", SEND_MODES) ?? "auto", clientRequestId: text(input, "clientRequestId") }
}
export function readCancel(input: Input) {
  const reason = text(input, "reason")
  if (reason && reason.length > MAX_REASON_CHARS) throw new Error(`\`reason\` takes ${MAX_REASON_CHARS} characters at most.`)
  return { task: taskId(input), reason }
}
