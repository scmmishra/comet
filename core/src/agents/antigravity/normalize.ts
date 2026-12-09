import { SERVER_NAME } from "../../tools/mcp"
import { isAutoApprovedCometTool } from "../../tools/rows"
import { acpToolReader, stringField, type ToolReader } from "../acp/tools"
import type { ToolCall } from "../acp/protocol"
import { childCallTitle } from "./children"

/** Where Antigravity's tools put the command they run, by the names T3 Code found, in the order it reads them. */
const COMMAND_INPUTS = ["CommandLine", "command_line", "commandLine", "command"]
/** Where a finished command repeats it. */
const COMMAND_OUTPUTS = ["commandLine", "command_line"]
/** Where a finished command keeps what it printed. */
const OUTPUT_FIELDS = ["combinedOutput", "combined_output"]
/**
 * The title of a call of one of Comet's tools, such as `Run mcp_comet_delegate`. Antigravity names an MCP
 * tool `mcp_<server>_<tool>`, and its call's input holds only the tool's arguments.
 */
const COMET_TOOL_TITLE = new RegExp(`^Run mcp_${SERVER_NAME}_(\\w+)\\??$`)
/** The title of the call that updates Antigravity's plan, a checklist of steps, as T3 Code found it. */
const UPDATE_STEPS_TITLE = "Run update_steps"

/** Where a finished command keeps its exit code, as T3 Code found them. */
const EXIT_CODE_FIELDS = ["exitCode", "exit_code"]
/** The line agy 1.5 starts a command's text output with, after its timestamps. */
const EXIT_LINE = /^Command exited with code (-?\d+)\.$/m

const firstField =(raw: unknown, keys: readonly string[]) => keys.map((key) => stringField(raw, key)).find((value) => value !== undefined)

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

/** Whether a call runs an auto-approved Comet built-in or read-only gateway tool (never `mcp_call`, `mcp_read_resource`, or a shell command). */
export function isCometTool(call: ToolCall): boolean {
  if (call.kind === "execute" || antigravityTools.command(call) !== undefined) return false
  const match = COMET_TOOL_TITLE.exec(call.title?.trim() ?? "")
  return !!match && isAutoApprovedCometTool(match[1]!)
}
