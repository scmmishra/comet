import { acpToolReader, stringField, type ToolReader } from "./tools"
import type { ToolCall } from "./protocol"
import { childCallTitle } from "./children"
import { cometToolPolicy } from "../../engine/driver"

/** Where Antigravity's tools put the command they run, by the names T3 Code found, in the order it reads them. */
const COMMAND_INPUTS = ["CommandLine", "command_line", "commandLine", "command"]
/** Where a finished command repeats it. */
const COMMAND_OUTPUTS = ["commandLine", "command_line"]
/** Where a finished command keeps what it printed. */
const OUTPUT_FIELDS = ["combinedOutput", "combined_output"]
/** The title of the call that updates Antigravity's plan, a checklist of steps, as T3 Code found it. */
const UPDATE_STEPS_TITLE = "Run update_steps"

/** Where a finished command keeps its exit code, as T3 Code found them. */
const EXIT_CODE_FIELDS = ["exitCode", "exit_code"]
/** The line agy 1.5 starts a command's text output with, after its timestamps. */
const EXIT_LINE = /^Command exited with code (-?\d+)\.$/m

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const cometPatterns = new Map<string, RegExp>()
function cometToolPattern(serverName: string): RegExp {
  let pattern = cometPatterns.get(serverName)
  if (!pattern) {
    pattern = new RegExp(`^Run mcp_${escapeRegExp(serverName)}_(\\w+)\\??$`)
    cometPatterns.set(serverName, pattern)
  }
  return pattern
}

/** Whether a call runs any MCP tool on `serverName`, even one whose name cannot be read. A shell command never does. */
export function isCometServerCall(call: ToolCall, serverName: string): boolean {
  if (call.kind === "execute" || antigravityTools.command(call) !== undefined) return false
  return (call.title?.trim() ?? "").startsWith(`Run mcp_${serverName}_`)
}

/** The Comet MCP tool name when a call runs an MCP tool on `serverName`, or undefined when it names none. */
export function cometToolName(call: ToolCall, serverName: string): string | undefined {
  if (!isCometServerCall(call, serverName)) return undefined
  const match = cometToolPattern(serverName).exec(call.title?.trim() ?? "")
  return match?.[1]
}

const firstField = (raw: unknown, keys: readonly string[]) => keys.map((key) => stringField(raw, key)).find((value) => value !== undefined)

/**
 * A finished command's exit code. agy reports a command that exits non-zero as completed, so its exit code
 * says whether it failed. agy 1.5 writes it only in the text output, and T3 Code read it from `rawOutput`.
 */
function exitCode(call: ToolCall): number | undefined {
  const raw = call.rawOutput && typeof call.rawOutput === "object" ? (call.rawOutput as Record<string, unknown>) : {}
  const field = EXIT_CODE_FIELDS.map((key) => raw[key]).find((value) => typeof value === "number")
  if (typeof field === "number") return field
  const line = EXIT_LINE.exec(acpToolReader.output(call) ?? "")
  return line ? Number(line[1]) : undefined
}

/**
 * How Antigravity reports a tool call: its own field names in `rawInput` and `rawOutput`, else ACP's. Its
 * plan updates come as `update_steps` calls, of no kind or of kind `other`, since agy sends no ACP plan. A call
 * that starts its own subagents gets a title a person can read.
 */
export const antigravityTools: ToolReader = {
  command: (call: ToolCall) => firstField(call.rawInput, COMMAND_INPUTS) ?? firstField(call.rawOutput, COMMAND_OUTPUTS),
  output: (call: ToolCall) => firstField(call.rawOutput, OUTPUT_FIELDS) ?? acpToolReader.output(call),
  updatesPlan: (call: ToolCall) => (!call.kind || call.kind === "other") && call.title?.trim() === UPDATE_STEPS_TITLE,
  exitCode,
  title: childCallTitle,
}

/** Whether `cometToolPolicy` auto-approves a call of Comet's MCP server. A shell command never is one. */
export function isCometTool(call: ToolCall, serverName: string, autoApproved: Iterable<string>): boolean {
  return cometToolPolicy({ autoApprovedTools: [...autoApproved] }, cometToolName(call, serverName)) === "auto-approve"
}
