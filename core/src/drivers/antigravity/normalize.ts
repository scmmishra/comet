import { acpToolReader, mcpToolPattern, stringField, type ToolReader } from "./tools"
import type { ToolCall } from "./protocol"
import { childCallTitle } from "./children"
import { cometToolPolicy } from "../../engine/driver"

const COMMAND_INPUTS = ["CommandLine", "command_line", "commandLine", "command"]
const COMMAND_OUTPUTS = ["commandLine", "command_line"]
const OUTPUT_FIELDS = ["combinedOutput", "combined_output"]
const UPDATE_STEPS_TITLE = "Run update_steps"

const EXIT_CODE_FIELDS = ["exitCode", "exit_code"]
const EXIT_LINE = /^Command exited with code (-?\d+)\.$/m

export function isCometServerCall(call: ToolCall, serverName: string): boolean {
  if (call.kind === "execute" || antigravityTools.command(call) !== undefined) return false
  return (call.title?.trim() ?? "").startsWith(`Run mcp_${serverName}_`)
}

export function cometToolName(call: ToolCall, serverName: string): string | undefined {
  if (!isCometServerCall(call, serverName)) return undefined
  const match = mcpToolPattern(serverName).exec(call.title?.trim() ?? "")
  return match?.[1]
}

const firstField = (raw: unknown, keys: readonly string[]) => keys.map((key) => stringField(raw, key)).find((value) => value !== undefined)

function exitCode(call: ToolCall): number | undefined {
  const raw = call.rawOutput && typeof call.rawOutput === "object" ? (call.rawOutput as Record<string, unknown>) : {}
  const field = EXIT_CODE_FIELDS.map((key) => raw[key]).find((value) => typeof value === "number")
  if (typeof field === "number") return field
  const line = EXIT_LINE.exec(acpToolReader.output(call) ?? "")
  return line ? Number(line[1]) : undefined
}

export const antigravityTools: ToolReader = {
  command: (call: ToolCall) => firstField(call.rawInput, COMMAND_INPUTS) ?? firstField(call.rawOutput, COMMAND_OUTPUTS),
  output: (call: ToolCall) => firstField(call.rawOutput, OUTPUT_FIELDS) ?? acpToolReader.output(call),
  updatesPlan: (call: ToolCall) => (!call.kind || call.kind === "other") && call.title?.trim() === UPDATE_STEPS_TITLE,
  exitCode,
  title: childCallTitle,
}

export function isCometTool(call: ToolCall, serverName: string, autoApproved: Iterable<string>): boolean {
  return cometToolPolicy({ autoApprovedTools: [...autoApproved] }, cometToolName(call, serverName)) === "auto-approve"
}
