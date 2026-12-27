import type { PermissionAnswer, PermissionKind, Question, ThreadItem } from "@comet/protocol"
import type { CanUseTool, PermissionResult, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk"
import { clampCometAnswer, cometToolDetail, cometToolPolicy, cometToolScope, type ToolPolicyScope } from "../../engine/driver"
import { isRecord, textStart, trimString } from "../../platform/text"

export const ASK_USER_QUESTION = "AskUserQuestion", EXIT_PLAN_MODE = "ExitPlanMode"
export const cometToolPrefix = (serverName = "comet") => `mcp__${serverName}__`
export const cometTool = (name: string, serverName = "comet") => (name.startsWith(cometToolPrefix(serverName)) ? name.slice(cometToolPrefix(serverName).length) : undefined)
export const proposedPlan = (tool: string, input: Record<string, unknown>) => (tool === EXIT_PLAN_MODE && typeof input.plan === "string" && input.plan.trim() ? input.plan : undefined)

const COMMAND_TOOLS = new Set(["agent", "bash", "monitor", "sendmessage", "task", "taskstop", "todowrite", "toolsearch", "webfetch", "websearch"])
const FILE_CHANGE_TOOLS = new Set(["edit", "multiedit", "notebookedit", "write"])
const FILE_READ_TOOLS = new Set(["glob", "grep", "ls", "read"])
const SUMMARY_LENGTH = 400
// An allow rule for ExitPlanMode would pass every later plan.
const blocksSession = (tool: string, tools: ToolPolicyScope) => { if (tool === EXIT_PLAN_MODE) return true; const p = cometTool(tool, tools.name); return p !== undefined && cometToolPolicy(tools, p || undefined) === "prompt-once" }

export function permissionItem(tool: string, input: Record<string, unknown>, options: Parameters<CanUseTool>[2], tools?: ToolPolicyScope | string): Extract<ThreadItem, { type: "permission" }> {
  const server = cometToolScope(tools), key = tool.toLowerCase(), comet = cometTool(tool, server.name)
  const kind: PermissionKind = COMMAND_TOOLS.has(key) ? "command" : FILE_CHANGE_TOOLS.has(key) ? "file-change" : FILE_READ_TOOLS.has(key) ? "file-read" : "permission"
  const command = typeof input.command === "string" && input.command.trim() ? input.command : undefined
  const raw = ["file_path", "path", "filename"].map((k) => input[k]).find((v): v is string => typeof v === "string") ?? JSON.stringify(input)
  const detail = command ?? proposedPlan(tool, input) ?? options.title ?? options.description ?? options.decisionReason
    ?? (comet !== undefined ? cometToolDetail(comet, input, SUMMARY_LENGTH) : undefined)
    ?? `${tool}: ${raw.length > SUMMARY_LENGTH ? `${textStart(raw, SUMMARY_LENGTH - 3)}...` : raw}`
  const reason = Bun.stripANSI(options.decisionReason ?? "").trim()
  return {
    type: "permission", id: `permission:${options.toolUseID}`, requestId: options.toolUseID, tool, kind, detail,
    ...(reason && reason !== detail ? { reason } : {}), allowSession: !options.suppressAlwaysAllowRule && !blocksSession(tool, server),
  }
}

export function permissionResult(answer: PermissionAnswer, tool: string, input: Record<string, unknown>, suggestions: readonly PermissionUpdate[] | undefined, tools?: ToolPolicyScope | string): PermissionResult {
  const effective = clampCometAnswer(blocksSession(tool, cometToolScope(tools)), answer)
  // Without the mode, Claude Code carries out the plan in the mode the session had before plan, which may be Auto or Full access.
  if (effective === "allow") return { behavior: "allow", updatedInput: input, ...(tool === EXIT_PLAN_MODE ? { updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }] } : {}) }
  if (effective === "allow-session") {
    const rules = (suggestions ?? []).map((s) => ({ ...s, destination: "session" as const }))
    return { behavior: "allow", updatedInput: input, updatedPermissions: rules.length ? rules : [{ type: "addRules", rules: [{ toolName: tool }], behavior: "allow", destination: "session" }] }
  }
  return effective === "cancel" ? { behavior: "deny", message: "The user cancelled this tool call.", interrupt: true } : { behavior: "deny", message: "The user declined this tool call." }
}

export const keptApprovals = (approvals: readonly PermissionUpdate[]) => ({
  allowedTools: approvals.flatMap((u) => (u.type === "addRules" && u.behavior === "allow" ? u.rules.map(({ toolName, ruleContent }) => (ruleContent ? `${toolName}(${ruleContent})` : toolName)) : [])),
  additionalDirectories: approvals.flatMap((u) => (u.type === "addDirectories" ? u.directories : [])),
})

export function questionItem(input: Record<string, unknown>, requestId: string): Extract<ThreadItem, { type: "question" }> {
  const questions = (Array.isArray(input.questions) ? input.questions : []).flatMap((entry, index): Question[] => {
    const question = isRecord(entry) ? trimString(entry.question) : undefined
    if (!question || !isRecord(entry)) return []
    const options = (Array.isArray(entry.options) ? entry.options : []).flatMap((opt) => {
      const label = isRecord(opt) ? trimString(opt.label) : undefined, description = isRecord(opt) ? trimString(opt.description) : undefined
      return label ? [{ label, ...(description && description !== label ? { description } : {}) }] : []
    })
    return [{ header: trimString(entry.header) ?? `Question ${index + 1}`, question, options, multiSelect: entry.multiSelect === true }]
  })
  return { type: "question", id: `question:${requestId}`, requestId, questions }
}

export const questionResult = (input: Record<string, unknown>, answers: Readonly<Record<string, string>> | undefined): PermissionResult =>
  answers ? { behavior: "allow", updatedInput: { ...input, answers } } : { behavior: "deny", message: "The user dismissed the questions without answering." }
