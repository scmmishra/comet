import { SERVER_NAME } from "../engine/mcp/server"
import type { CometTool } from "../engine/mcp/tool"
import { firstLine, textStart, trimString } from "../platform/text"

export const INSTRUCTIONS = `Comet, the app you run in, can hand a task to another coding agent on this Mac, such as Claude Code, Codex or Antigravity.\nUse the \`${SERVER_NAME}\` tools for that when the user asks for another agent or one of its models, or asks for a second opinion from one. Use your own subagent tool for work your own models can do.\nCall \`list_agents\` once before the first \`delegate\`, to see which agents are ready and what their models are called. If the agent or model the user asked for is not there, say so. Do not pick another one unasked.\n\`delegate\` waits up to 30 seconds. If the task ends by then, it returns the other agent's final message. If not, the task goes on, and Comet sends you its final message when it ends. Do not wait or poll for it. The other agent works in the same folder, and sees only the task you write, not this conversation. So write a task that stands on its own: the goal, the files that matter, and what to report back.`

const str = (description: string) => ({ type: "string", description })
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
  description: "Hands a task to another coding agent. Returns the agent's final message if the task ends within 30 seconds. Otherwise the task goes on, and Comet sends its final message to this thread when it ends. The agent works in the same folder, with tools no broader than yours, and sees only `task`, not this conversation.",
  inputSchema: {
    type: "object", required: ["agent", "task"], additionalProperties: false,
    properties: {
      agent: str("The agent's id from `list_agents`, such as `codex`."),
      task: str("What the agent should do, written to stand on its own: the goal, the files that matter, and what to report back."),
      model: str("One of that agent's models from `list_agents`. Leave it out for the agent's default model."),
      effort: str("One of that model's effort levels from `list_agents`. Leave it out for the model's default."),
      title: str("A few words that name the task, shown to the user while it runs."),
    },
  },
  summary: (input) => `${String(input.agent ?? "another agent")}: ${taskWords(trimString(input.title) ?? String(input.task ?? ""))}`,
  label: (summary, done) => `${done ? "Handed a task to" : "Handing a task to"} ${summary}`,
}
