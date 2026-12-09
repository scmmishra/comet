import type { Step, StepKind } from "@comet/protocol"
import { NULL_PRESENTER, type CometToolPresenter } from "../../engine/driver"
import { commandLabel, editStep, type FileChange, PLAN_UPDATED, tool, type BareStep } from "../../engine/steps"
import { ASK_USER_QUESTION, EXIT_PLAN_MODE } from "./requests"

type Tool = Extract<Step, { type: "tool" }>
type BareTool = Extract<BareStep, { type: "tool" }>

/** Prefix Claude Code uses for an MCP server's tools, such as `mcp__comet__delegate`. */
export const cometToolPrefix = (serverName = "comet") => `mcp__${serverName}__`

/** The change each of Claude Code's tools that change a file makes. */
const CHANGE_BY_TOOL: Record<string, FileChange> = {
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Write: "write",
}

/** What each of Claude Code's other tools does, which picks its icon. Others are plain tools. */
const KIND_BY_TOOL: Record<string, StepKind> = {
  Bash: "command",
  BashOutput: "command",
  KillShell: "command",
  Read: "read",
  Grep: "search",
  Glob: "search",
  WebSearch: "web",
  WebFetch: "web",
}

/** A call of one of Claude Code's tools in a few words, after T3 Code: "Ran npm test", "Read core/src/main.ts". */
function label(step: BareTool, presenter: CometToolPresenter): string {
  const target = step.file ?? step.summary
  switch (step.name) {
    case "Bash":
      return commandLabel(step.summary, step.result)
    case "Read":
      return `Read ${target}`
    case "Grep":
      return `Searched ${target}`
    case "Glob":
      return `Searched files ${target}`
    case "WebSearch":
      return `Searched the web for ${target}`
    case "WebFetch":
      return `Fetched ${target}`
    case "TodoWrite":
    case "TaskCreate":
    case "TaskUpdate":
      return PLAN_UPDATED
    case "TaskList":
      return "Read the plan"
    case EXIT_PLAN_MODE:
      return "Proposed a plan"
    case ASK_USER_QUESTION:
      return step.result ? "Asked a question" : "Asking a question"
    case "Task":
    case "Agent":
      return `Started an agent: ${target}`
    default: {
      const comet = cometTool(step.name, presenter.serverName)
      return comet ? presenter.label(comet, step.summary, !!step.result) : `${step.name} ${target}`.trim()
    }
  }
}

/** The tool of `serverName`'s MCP server that a tool name stands for, or undefined for any other tool. */
export const cometTool = (name: string, serverName = "comet") => {
  const prefix = cometToolPrefix(serverName)
  return name.startsWith(prefix) ? name.slice(prefix.length) : undefined
}

/**
 * A call of one of Claude Code's tools as a step, with its kind and label. A proposed plan shows the plan,
 * which its summary holds, in place of Claude Code's answer to it, so the user can read it again.
 */
export function toolStep(found: BareTool, presenter: CometToolPresenter = NULL_PRESENTER): Tool {
  const step = found.name === EXIT_PLAN_MODE && found.result ? { ...found, result: { ...found.result, output: found.summary } } : found
  const change = Object.hasOwn(CHANGE_BY_TOOL, step.name) ? CHANGE_BY_TOOL[step.name]! : undefined
  return change ? editStep(step, change, step.file ?? step.summary) : tool(step, KIND_BY_TOOL[step.name] ?? "other", label(step, presenter))
}
