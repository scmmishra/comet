import { SERVER_NAME } from "../engine/mcp/server"
import type { CometTool } from "../engine/mcp/tool"
import { firstLine, textStart, trimString } from "../platform/text"

export const ROLES = ["implementation", "research", "review", "design", "test", "general"] as const
export const MODES = ["async", "wait"] as const
export const DEFAULT_WAIT_MS = 30_000
// agy stops a tool call after 3 minutes, so a call must return well before that.
export const MAX_WAIT_MS = 45_000
export const MAX_REASON_CHARS = 2_000

export const INSTRUCTIONS = `Comet, the app you run in, can hand a task to another coding agent on this Mac, such as Claude Code, Codex or Antigravity, or to a new session of your own agent.\nUse the \`${SERVER_NAME}\` tools for that when the user asks for another agent or one of its models, asks for a second opinion from one, or asks you to delegate a task. Use your own subagent tool for other work your own models can do.\nCall \`list_agents\` once before the first \`delegate\`, to see which agents are ready and what their models are called. If the agent or model the user asked for is not there, say so. Do not pick another one unasked.\n\`delegate\` starts the task in the background and returns its status. When the task ends, Comet sends you its result in a message. Do not wait on it or poll it. Continue other work, and end your turn when none is left. Set \`mode\` to \`wait\` only for a short task whose result you need before you can go on.\n\`task_status\` shows one task, or lists all the tasks of this thread. \`task_wait\` waits up to ${MAX_WAIT_MS / 1000} seconds for a task's result. \`task_cancel\` stops a task you no longer need. Only the thread that delegated a task can use them on it. If a status shows a pending question or approval, the user answers it in Comet.\nThe other agent works in the same folder, and sees only the task you write, not this conversation. So write a task that stands on its own: the goal, the files that matter, and what to report back.`

const str = (description: string) => ({ type: "string", description })
const taskId = str("The task's id, from `delegate` or `task_status`.")
const timeoutMs = (when: string) => ({ type: "integer", minimum: 1, description: `How long to wait${when}, in milliseconds. ${DEFAULT_WAIT_MS} by default, and ${MAX_WAIT_MS} at most.` })
export const taskWords = (text: string) => textStart(firstLine(text), 80)

export const LIST_AGENTS: CometTool = {
  name: "list_agents", autoApproved: true,
  description: "Lists the coding agents Comet can hand a task to, whether each is ready, and each one's models and effort levels. Call it once before the first `delegate`.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  summary: () => "",
  label: (_, done) => (done ? "Listed the agents" : "Listing the agents"),
}

export const DELEGATE: CometTool = {
  name: "delegate", autoApproved: true,
  description: "Hands a task to another coding agent, or to a new session of your own. The task runs in the background, and the call returns its status. Comet sends the result to this thread in a message when the task ends, so do not poll for it. The agent works in the same folder, with tools no broader than yours, and sees only `task`, not this conversation.",
  inputSchema: {
    type: "object", required: ["task"], additionalProperties: false,
    properties: {
      task: str("What the agent should do, written to stand on its own: the goal, the files that matter, and what to report back."),
      agent: str("The agent's id from `list_agents`, such as `codex`. Leave it out for your own agent, with your model and effort."),
      model: str("One of that agent's models from `list_agents`. Leave it out for the agent's default model."),
      effort: str("One of that model's effort levels from `list_agents`. Leave it out for the model's default."),
      title: str("A few words that name the task, shown to the user while it runs."),
      role: { type: "string", enum: ROLES, description: "The part the agent plays. Any role but `general` adds one line that names it in front of the task." },
      mode: { type: "string", enum: MODES, description: "`async`, the default, returns at once. `wait` returns when the task ends, when it asks a question or for permission, or when the time is up. The task then goes on, and its result comes in a message." },
      timeoutMs: timeoutMs(" in `wait` mode"),
      clientRequestId: str("An id you choose for this call. A repeat of the call with the same id returns the first task and starts nothing."),
    },
  },
  summary: (input) => `${trimString(input.agent) ?? "a subagent"}: ${taskWords(trimString(input.title) ?? String(input.task ?? ""))}`,
  label: (summary, done) => `${done ? "Handed a task to" : "Handing a task to"} ${summary}`,
}

export const TASK_STATUS: CometTool = {
  name: "task_status", autoApproved: true,
  description: "Shows the status of a task this thread delegated, with its result once it has one. Without `task`, lists all of this thread's tasks, newest first. Do not use it to poll a running task: Comet sends its result in a message.",
  inputSchema: { type: "object", additionalProperties: false, properties: { task: str("The task's id. Leave it out to list this thread's tasks.") } },
  summary: (input) => (trimString(input.task) ? "a task" : "the tasks"),
  label: (summary, done) => `${done ? "Checked" : "Checking"} ${summary}`,
}

export const TASK_WAIT: CometTool = {
  name: "task_wait", autoApproved: true,
  description: "Waits for the result of a task this thread delegated, and returns its status. Ends early when the task asks a question or for permission. If the time runs out, the task goes on, and Comet sends its result in a message. Use it only when you cannot go on without the result.",
  inputSchema: { type: "object", required: ["task"], additionalProperties: false, properties: { task: taskId, timeoutMs: timeoutMs("") } },
  summary: () => "a task",
  label: (summary, done) => `${done ? "Waited for" : "Waiting for"} ${summary}`,
}

export const TASK_CANCEL: CometTool = {
  name: "task_cancel", autoApproved: true,
  description: "Stops a task this thread delegated. A task that already ended keeps its result. Comet sends no message for a task you stop.",
  inputSchema: { type: "object", required: ["task"], additionalProperties: false, properties: { task: taskId, reason: { ...str("Why you stop it, saved with the task and shown to the user."), maxLength: MAX_REASON_CHARS } } },
  summary: (input) => { const reason = trimString(input.reason); return `a task${reason ? `: ${taskWords(reason)}` : ""}` },
  label: (summary, done) => `${done ? "Stopped" : "Stopping"} ${summary}`,
}

export const DELEGATE_TOOLS: readonly CometTool[] = [LIST_AGENTS, DELEGATE, TASK_STATUS, TASK_WAIT, TASK_CANCEL]
