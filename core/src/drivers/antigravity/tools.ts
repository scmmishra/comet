import type { StepKind, TextEdit, ThreadItem } from "@comet/protocol"
import { NULL_PRESENTER, type CometToolPresenter } from "../../engine/driver"
import { commandLabel, cutOutput, cutSummary, editStep, PLAN_UPDATED, relativeTo, tool } from "../../engine/steps"
import type { ToolCall, ToolKind } from "./protocol"

type ToolItem = Extract<ThreadItem, { type: "tool" }>

const mcpPatterns = new Map<string, RegExp>()
export function mcpToolPattern(serverName: string): RegExp {
  let pattern = mcpPatterns.get(serverName)
  if (!pattern) {
    pattern = new RegExp(`^Run mcp_${escapeRegExp(serverName)}_(\\w+)\\??$`)
    mcpPatterns.set(serverName, pattern)
  }
  return pattern
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export interface ToolReader {
  command(call: ToolCall): string | undefined
  output(call: ToolCall): string | undefined
  title?(call: ToolCall): string | undefined
  updatesPlan?(call: ToolCall): boolean
  exitCode?(call: ToolCall): number | undefined
}

export const acpToolReader: ToolReader = {
  command: (call) => stringField(call.rawInput, "command"),
  output(call) {
    const text = (call.content ?? []).flatMap((entry) => (entry.type === "content" && entry.content.type === "text" ? [entry.content.text] : []))
    if (text.length) return text.join("\n")
    return typeof call.rawOutput === "string" ? call.rawOutput : undefined
  },
}

export function stringField(raw: unknown, key: string): string | undefined {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>)[key] : undefined
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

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

function filePath(call: ToolCall): string | undefined {
  return call.locations?.[0]?.path ?? call.content?.find((entry) => entry.type === "diff")?.path
}

function diffEdits(call: ToolCall): TextEdit[] {
  return (call.content ?? []).flatMap((entry) => (entry.type === "diff" ? [{ before: entry.oldText ?? "", after: entry.newText }] : []))
}
