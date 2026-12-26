import { SERVER_NAME } from "../engine/mcp/server"
import type { CometTool } from "../engine/mcp/tool"
import { firstLine, textStart, trimString } from "../platform/text"

export const ROLES = ["implementation", "research", "review", "design", "test", "general"] as const
export const MODES = ["async", "wait"] as const
export const SEND_MODES = ["auto", "queue", "steer", "restart"] as const
export type SendMode = (typeof SEND_MODES)[number]
export const DEFAULT_WAIT_MS = 30_000
// agy stops a tool call after 3 minutes, so a call must return well before that.
export const MAX_WAIT_MS = 45_000
export const MAX_REASON_CHARS = 2_000
export const READ_VIEWS = ["messages", "activity"] as const
export const DEFAULT_READ_ITEMS = 10
export const MAX_READ_ITEMS = 100
export const DEFAULT_READ_CHARS = 500
export const MAX_READ_CHARS = 20_000
export const MAX_AWAITED_IDS = 20
export const ISOLATIONS = ["shared", "worktree"] as const
export const MAX_SCHEMA_CHARS = 32_000
// A task's row is read on every message to its thread, so the outputs of a task that is continued many times must not pile up in it.
export const MAX_EARLIER_RESULTS = 10

export const INSTRUCTIONS = `Comet, the app you run in, can hand a task to another coding agent on this Mac, such as Claude Code, Codex or Antigravity, or to a new session of your own agent.\nUse the \`${SERVER_NAME}\` tools for that when the user asks for another agent or one of its models, asks for a second opinion from one, or asks you to delegate a task. Use your own subagent tool for other work your own models can do.\nCall \`list_agents\` once before the first \`delegate\`, to see which agents are ready and what their models are called. If the agent or model the user asked for is not there, say so. Do not pick another one unasked.\n\`delegate\` starts the task in the background and returns its status. When the task ends, Comet sends you its result in a message. Do not wait on it or poll it. Continue other work, and end your turn when none is left. Set \`mode\` to \`wait\` only for a short task whose result you need before you can go on.\n\`task_status\` shows one task, or lists all the tasks of this thread. \`task_wait\` waits up to ${MAX_WAIT_MS / 1000} seconds for a task's result. \`task_send\` sends a message to a task, to correct it while it runs or to continue it after it ended. The task keeps its full context, so follow up with \`task_send\` instead of a new task. \`task_read\` shows what a task said and did, when its result does not tell you enough. \`task_cancel\` stops a task you no longer need. Only the thread that delegated a task can use them on it. The user's Stop on this thread also stops its tasks. If a task asks a question, answer it with \`task_answer\` when the answer follows from the task or the user's instructions. Otherwise ask the user, then answer it. The user can also answer it in Comet. Only the user can answer a pending approval.\nThe other agent works in the same folder, unless you set \`isolation\` to \`worktree\`. That gives the task a checkout and a branch of its own, so tasks that run at once do not edit the same files. It sees only the task and the messages you write, not this conversation. So write a task that stands on its own: the goal, the files that matter, and what to report back.\nA task can leave commands running in the background after it ends, such as a dev server. Its result names them, and \`task_status\` lists them in \`backgroundTasks\`. If one ends, the task may go on by itself and send you another result.\nSet \`outputSchema\` when you need a result as data. The status then has it in \`output\`.`
/** What a task reads after `INSTRUCTIONS`. */
export const CHILD_INSTRUCTION = "As a subagent or child, do the work yourself. Start no subagents unless your task says to."
export const WAIT_INSTRUCTIONS = 'To wait for a background command, call background_wait with taskIds: ["<id>"] before you end your turn. Do not mark work you leave running, such as a dev server.'
export const SUBMIT_INSTRUCTIONS = "Call submit_output only when a message asks you to."
export const NO_COMMAND_MATCHED = "None of these IDs is running background work on this thread, so this request registers no wait for them. If the task already finished, read its output now."

const str = (description: string) => ({ type: "string", description })
const taskId = str("The task's id, from `delegate` or `task_status`.")
const timeoutMs = (when: string) => ({ type: "integer", minimum: 1, description: `How long to wait${when}, in milliseconds. ${DEFAULT_WAIT_MS} by default, and ${MAX_WAIT_MS} at most.` })
const outputSchema = (what: string, more = "") => ({ type: "object", description: `A JSON Schema for a result ${what} must return as data, in \`output\` of its status. Comet adds it to the end of the message. Give each object in it \`type: "object"\`. ${MAX_SCHEMA_CHARS} characters of JSON at most.${more}` })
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
  description: "Hands a task to another coding agent, or to a new session of your own. The task runs in the background, and the call returns its status. Comet sends the result to this thread in a message when the task ends, so do not poll for it. The agent works in the same folder unless you set `isolation`, with tools no broader than yours, and sees only `task`, not this conversation. To follow up on a task you already delegated, use `task_send`, since that agent keeps its context.",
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
      isolation: { type: "string", enum: ISOLATIONS, description: "`shared`, the default, works in your folder. `worktree` makes a new Git worktree with a branch of its own, from your folder's HEAD commit. Use it when tasks that run at once would edit the same files. Your uncommitted changes are not in it, and the call returns once it is made. `dir` and `branch` in the status name it. It is refused if this thread asks the user before every change. Comet never removes it: you or the user decide what to do with the branch." },
      outputSchema: outputSchema("the task"),
    },
  },
  summary: (input) => `${trimString(input.agent) ?? "a subagent"}: ${taskWords(trimString(input.title) ?? String(input.task ?? ""))}`,
  label: (summary, done) => `${done ? "Handed a task to" : "Handing a task to"} ${summary}`,
}

export const TASK_STATUS: CometTool = {
  name: "task_status", autoApproved: true,
  description: "Shows the status of a task this thread delegated, with its result once it has one, the data it returned in `output` if you asked for some, and the background commands it still runs in `backgroundTasks`. The task does not end before a command with `awaited: true` does. Without `task`, lists all of this thread's tasks, newest first. A listed task with `unread: true` has a result or a question you have not received, so read that task by its id. `unreadRuns` names its earlier runs whose results you have not received, so read each with `run`. Do not use it to poll a running task: Comet sends its result in a message.",
  inputSchema: { type: "object", additionalProperties: false, properties: { task: str("The task's id. Leave it out to list this thread's tasks."), run: { type: "integer", minimum: 1, description: `The run to show, such as the \`run\` that \`task_send\` returned. Leave it out for the latest run. An earlier result is kept only if you have not received it or it has an \`output\`, and only the newest ${MAX_EARLIER_RESULTS} of them. Read what the task said in any other run with \`task_read\`.` } } },
  summary: (input) => (trimString(input.task) ? "a task" : "the tasks"),
  label: (summary, done) => `${done ? "Checked" : "Checking"} ${summary}`,
}

export const TASK_WAIT: CometTool = {
  name: "task_wait", autoApproved: true,
  description: "Waits for the result of a task this thread delegated, and returns its status. If messages wait to start runs of their own, it waits for the last of them, and Comet sends the results of the runs before it in messages. Ends early when the task asks a question or for permission. If the time runs out, the task goes on, and Comet sends its result in a message. Use it only when you cannot go on without the result.",
  inputSchema: { type: "object", required: ["task"], additionalProperties: false, properties: { task: taskId, timeoutMs: timeoutMs("") } },
  summary: () => "a task",
  label: (summary, done) => `${done ? "Waited for" : "Waiting for"} ${summary}`,
}

export const TASK_SEND: CometTool = {
  name: "task_send", autoApproved: true,
  description: "Sends a message to a task this thread delegated, to correct it while it runs or to continue it after it ended or was stopped. The task keeps the full context of its earlier work. The call returns at once with `delivery`, which says what became of the message: `started`, `steered`, `queued` or `restarted`. `run` in it is the run the message belongs to. Comet sends the task's result to this thread in a message when it ends, so do not poll for it.",
  inputSchema: {
    type: "object", required: ["task", "message"], additionalProperties: false,
    properties: {
      task: taskId,
      message: str("What to tell the task. It reaches the task as written."),
      mode: { type: "string", enum: SEND_MODES, description: "`auto`, the default, starts a turn in a task that ended, steers the message into a running turn, or queues it if the agent cannot take it now. `queue` runs the message as a new turn after the current work. `steer` puts it into the running turn, or fails. `restart` interrupts the running turn and runs the message next." },
      clientRequestId: str("An id you choose for this message. A repeat of the call with the same id sends nothing and returns the task's state."),
      outputSchema: outputSchema("the run", " Such a message always starts a run of its own, with its own result. If a run is open, the message waits until that run ends, so `steer` and `restart` act as `queue`."),
    },
  },
  summary: (input) => { const message = trimString(input.message); return `a task${message ? `: ${taskWords(message)}` : ""}` },
  label: (summary, done) => `${done ? "Messaged" : "Messaging"} ${summary}`,
}

export const TASK_READ: CometTool = {
  name: "task_read", autoApproved: true,
  description: "Reads the thread of a task this thread delegated, newest item first. Use it when the task's result does not tell you enough. While a turn runs, the reply being written may be missing. If `earlierPosition` is in the result, older items remain.",
  inputSchema: {
    type: "object", required: ["task"], additionalProperties: false,
    properties: {
      task: taskId,
      view: { type: "string", enum: READ_VIEWS, description: "`messages`, the default, shows the messages to the task, its replies and its errors. `activity` adds its tool calls and the files it changed." },
      limit: { type: "integer", minimum: 1, description: `The most items to return. ${DEFAULT_READ_ITEMS} by default, and ${MAX_READ_ITEMS} at most. A large page returns fewer.` },
      chars: { type: "integer", minimum: 1, description: `The most characters of one item's text. ${DEFAULT_READ_CHARS} by default, and ${MAX_READ_CHARS} at most. An item with \`cut: true\` had more.` },
      before: { type: "integer", minimum: 1, description: "Returns only items older than this position. Pass `earlierPosition` from the last call to read on." },
    },
  },
  summary: () => "a task",
  label: (summary, done) => `${done ? "Read" : "Reading"} ${summary}`,
}

export const TASK_ANSWER: CometTool = {
  name: "task_answer", autoApproved: true,
  description: "Answers a question that a task this thread delegated asked, so the task can go on, and returns the task's status. Answer only when the answer follows from the task or the user's instructions. Otherwise ask the user, then answer. It cannot answer a permission prompt.",
  inputSchema: {
    type: "object", required: ["task", "requestId", "answers"], additionalProperties: false,
    properties: {
      task: taskId,
      requestId: str("The `requestId` of the `pendingQuestion` in the task's status."),
      answers: { type: "object", additionalProperties: { type: "string" }, description: "One answer for every question in `pendingQuestion`. The key is the question's `id`, or its `question` text if it has no `id`. The value is the exact `label` of an option, or your own words. If the question has `multiSelect`, join several labels with a comma and a space." },
    },
  },
  summary: () => "a task's question",
  label: (summary, done) => `${done ? "Answered" : "Answering"} ${summary}`,
}

export const TASK_CANCEL: CometTool = {
  name: "task_cancel", autoApproved: true,
  description: "Stops a task this thread delegated, and first the tasks it delegated itself. A task that already ended keeps its result. Comet sends no message for a task you stop.",
  inputSchema: { type: "object", required: ["task"], additionalProperties: false, properties: { task: taskId, reason: { ...str("Why you stop it, saved with the task and shown to the user."), maxLength: MAX_REASON_CHARS } } },
  summary: (input) => { const reason = trimString(input.reason); return `a task${reason ? `: ${taskWords(reason)}` : ""}` },
  label: (summary, done) => `${done ? "Stopped" : "Stopping"} ${summary}`,
}

/** A tool of the task itself, not of the thread that delegates it. */
export const BACKGROUND_WAIT: CometTool = {
  name: "background_wait", autoApproved: true, alwaysLoad: true,
  description: "Says that you are waiting on background commands you started, so your work is not reported as done before they end. Call it before you end your turn. It returns at once, and you go on when a command ends. Do not use it for a command you leave running, such as a dev server.",
  inputSchema: {
    type: "object", required: ["taskIds"], additionalProperties: false,
    properties: {
      taskIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_AWAITED_IDS, description: "The ids you got when you started the commands." },
      waiting: { type: "boolean", description: "`true` by default. `false` says that you no longer wait on them." },
    },
  },
  summary: (input) => (input.waiting === false ? "no background commands" : "background commands"),
  label: (summary, done) => `${done ? "Set" : "Setting"} the task to wait for ${summary}`,
}

/** A tool of the task itself, not of the thread that delegates it. */
export const SUBMIT_OUTPUT: CometTool = {
  name: "submit_output", autoApproved: true, alwaysLoad: true,
  description: "Returns the result of your work as data, when a message asks for it. Pass JSON text that matches the JSON Schema in that message. If it does not match, the error says what did not fit. Correct it and call again. A second accepted call replaces the first.",
  inputSchema: { type: "object", required: ["json"], additionalProperties: false, properties: { json: str("The result, as JSON text.") } },
  summary: () => "the output",
  label: (summary, done) => `${done ? "Submitted" : "Submitting"} ${summary}`,
}

export const DELEGATE_TOOLS: readonly CometTool[] = [LIST_AGENTS, DELEGATE, TASK_STATUS, TASK_WAIT, TASK_SEND, TASK_READ, TASK_ANSWER, TASK_CANCEL]
