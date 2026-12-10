import type { StepKind, TextEdit, ThreadItem } from "@comet/protocol"
import { NULL_PRESENTER, type CometToolPresenter } from "../../engine/driver"
import { commandLabel, cutOutput, cutSummary, editStep, PLAN_UPDATED, relativeTo, tool } from "../../engine/steps"
import type { ToolCall, ToolKind } from "./protocol"

type ToolItem = Extract<ThreadItem, { type: "tool" }>

const mcpPatterns = new Map<string, RegExp>()
/** Cached regex matching an ACP MCP tool call title (`Run mcp_<serverName>_<tool>`). */
export function mcpToolPattern(serverName: string): RegExp {
  let pattern = mcpPatterns.get(serverName)
  if (!pattern) {
    pattern = new RegExp(`^Run mcp_${escapeRegExp(serverName)}_(\\w+)\\??$`)
    mcpPatterns.set(serverName, pattern)
  }
  return pattern
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * Where an agent keeps what a tool call ran and printed, and which of its calls update its plan. ACP has no
 * field for any of them, so each agent puts the first two in its own `rawInput` and `rawOutput`, or in the
 * call's content, and names its plan's tool in its own way.
 */
export interface ToolReader {
  /** The shell command an execute call runs. */
  command(call: ToolCall): string | undefined
  /** What the call printed or answered. */
  output(call: ToolCall): string | undefined
  /** A title for a call whose own title only names its tool, such as `Run invoke_subagent`. Undefined keeps the call's title. */
  title?(call: ToolCall): string | undefined
  /** Whether the call updates the agent's plan. */
  updatesPlan?(call: ToolCall): boolean
  /** The exit code of a finished command, for an agent that reports a failed command as completed. */
  exitCode?(call: ToolCall): number | undefined
}

/** How an agent that follows ACP's own fields reports a call: the command in `rawInput.command`, the output as text content. */
export const acpToolReader: ToolReader = {
  command: (call) => stringField(call.rawInput, "command"),
  output(call) {
    const text = (call.content ?? []).flatMap((entry) => (entry.type === "content" && entry.content.type === "text" ? [entry.content.text] : []))
    if (text.length) return text.join("\n")
    return typeof call.rawOutput === "string" ? call.rawOutput : undefined
  },
}

/** A string field of a raw input or output, when it is an object that has one. */
export function stringField(raw: unknown, key: string): string | undefined {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>)[key] : undefined
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

/**
 * A tool call as the thread draws it, from everything the agent reported about it so far. ACP's kind
 * picks the tool's name and step kind, after the names Claude Code's tools show under. A call its turn
 * ended without shows `unfinished` as its result.
 */
export function toolItem(
  dir: string,
  call: ToolCall,
  reader: ToolReader,
  unfinished?: ToolItem["result"],
  presenter: CometToolPresenter = NULL_PRESENTER,
): ThreadItem {
  const command = reader.command(call)
  const kind: ToolKind = call.kind ?? (command ? "execute" : "other")
  const title = reader.title?.(call) ?? (call.title?.trim() || kind)
  const shortTitle = cutSummary(title)
  const path = filePath(call)
  const target = path ? relativeTo(dir, path) : shortTitle
  const failed = call.status === "failed" || (call.status === "completed" && kind === "execute" && (reader.exitCode?.(call) ?? 0) !== 0)
  const result = unfinished ?? (call.status === "completed" || call.status === "failed" ? { output: cutOutput(reader.output(call) ?? ""), isError: failed } : undefined)
  if (kind !== "execute" && !command) {
    const match = mcpToolPattern(presenter.serverName).exec(call.title?.trim() ?? "")
    if (match) {
      const cometTool = match[1]!
      const visual = presenter.visual(call.toolCallId, cometTool, call.rawInput)
      if (visual) return visual
      const cometSummary = presenter.summary(cometTool, call.rawInput)
      if (cometSummary !== undefined) {
        return tool({ type: "tool", id: call.toolCallId, name: `${presenter.serverName}.${cometTool}`, summary: cometSummary, ...(result ? { result } : {}) }, "other", presenter.label(cometTool, cometSummary, !!result))
      }
    }
  }
  const step = (name: string, stepKind: StepKind, summary: string, label: string) => tool({ type: "tool", id: call.toolCallId, name, summary, ...(result ? { result } : {}) }, stepKind, label)
  if (reader.updatesPlan?.(call)) return step(shortTitle, "other", shortTitle, PLAN_UPDATED)
  switch (kind) {
    case "execute":
      return step("Bash", "command", command ?? shortTitle, commandLabel(command ?? shortTitle, result))
    case "edit":
    case "delete":
    case "move": {
      const edits = diffEdits(call)
      return editStep({ type: "tool", id: call.toolCallId, name: "Edit", summary: target, ...(path ? { file: target } : {}), ...(edits.length ? { edits } : {}), ...(result ? { result } : {}) }, kind, target)
    }
    case "read":
      return step("Read", "read", target, `Read ${target}`)
    case "search":
      return step("Search", "search", shortTitle, `Searched ${shortTitle}`)
    case "fetch":
      return step("Fetch", "web", shortTitle, `Fetched ${shortTitle}`)
    default:
      return step(shortTitle, "other", shortTitle, shortTitle)
  }
}

/** The file a call works on: the first place it reports, else the first file it changed. */
function filePath(call: ToolCall): string | undefined {
  return call.locations?.[0]?.path ?? call.content?.find((entry) => entry.type === "diff")?.path
}

/** The before and after text of each file the call changed. A new file has no before. */
function diffEdits(call: ToolCall): TextEdit[] {
  return (call.content ?? []).flatMap((entry) => (entry.type === "diff" ? [{ before: entry.oldText ?? "", after: entry.newText }] : []))
}
