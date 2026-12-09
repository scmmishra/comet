import { DELEGATE, LIST_AGENTS } from "../delegate/tools"
import { MCP_CALL, MCP_DESCRIBE, MCP_READ_RESOURCE, MCP_SEARCH } from "../engine/mcp/meta-tools"
import { LOAD_SKILL } from "../engine/skills/tool"
import { SHOW } from "../visuals/show"
import { MOVE_TO_WORKTREE } from "./move"
import { given, type CometTool } from "./tool"
import { OPEN_DIFF, OPEN_FILE } from "./view-pane"

/** Every tool Comet offers, whichever sessions get it, so a thread names a call of any of them. */
const TOOLS: readonly CometTool[] = [
  LIST_AGENTS,
  DELEGATE,
  MOVE_TO_WORKTREE,
  SHOW,
  OPEN_FILE,
  OPEN_DIFF,
  MCP_SEARCH,
  MCP_DESCRIBE,
  MCP_CALL,
  MCP_READ_RESOURCE,
  LOAD_SKILL,
]

/**
 * Built-in and read-only Comet tools auto-approved in every permission mode.
 * Excludes `mcp_call` and `mcp_read_resource` so external MCP invocations obey each session's permission mode.
 */
export const AUTO_APPROVED_COMET_TOOLS: ReadonlySet<string> = new Set([
  LIST_AGENTS.name,
  DELEGATE.name,
  MOVE_TO_WORKTREE.name,
  SHOW.name,
  OPEN_FILE.name,
  OPEN_DIFF.name,
  MCP_SEARCH.name,
  MCP_DESCRIBE.name,
  LOAD_SKILL.name,
])

export const isAutoApprovedCometTool = (name: string) => AUTO_APPROVED_COMET_TOOLS.has(name)

/** What a call of one of Comet's tools was given, in short, for its row in a thread. Undefined for a tool that is not Comet's. */
export function cometToolSummary(tool: string, input: unknown): string | undefined {
  return TOOLS.find((found) => found.name === tool)?.summary(given(input))
}

/** A call of one of Comet's tools in a few words, from its summary, whichever agent made it. */
export function cometToolLabel(tool: string, summary: string, done: boolean): string {
  return TOOLS.find((found) => found.name === tool)?.label(summary, done) ?? `${tool} ${summary}`.trim()
}
