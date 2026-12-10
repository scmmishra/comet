import type { PermissionAnswer, PermissionKind, Question, ThreadItem } from "@comet/protocol"
import type { CanUseTool, PermissionResult, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk"
import { stripVTControlCharacters } from "node:util"
import { textStart } from "../../platform/text"
import { cometToolDetail, cometToolPolicy, type McpEndpoint } from "../../engine/driver"

type PermissionItem = Extract<ThreadItem, { type: "permission" }>
type QuestionItem = Extract<ThreadItem, { type: "question" }>
type RequestOptions = Parameters<CanUseTool>[2]

export const ASK_USER_QUESTION = "AskUserQuestion"
export const EXIT_PLAN_MODE = "ExitPlanMode"

export const proposedPlan = (tool: string, input: Record<string, unknown>) => (tool === EXIT_PLAN_MODE && typeof input.plan === "string" && input.plan.trim() ? input.plan : undefined)

const KINDS: Record<string, PermissionKind> = {
  agent: "command",
  bash: "command",
  monitor: "command",
  sendmessage: "command",
  task: "command",
  taskstop: "command",
  todowrite: "command",
  toolsearch: "command",
  webfetch: "command",
  websearch: "command",
  edit: "file-change",
  multiedit: "file-change",
  notebookedit: "file-change",
  write: "file-change",
  glob: "file-read",
  grep: "file-read",
  ls: "file-read",
  read: "file-read",
}

const SUMMARY_LENGTH = 400

type ToolPolicyScope = Pick<McpEndpoint, "name" | "autoApprovedTools">
const DEFAULT_TOOLS: ToolPolicyScope = { name: "comet", autoApprovedTools: [] }

const scope = (tools: ToolPolicyScope | string): ToolPolicyScope => (typeof tools === "string" ? { name: tools, autoApprovedTools: [] } : tools)

function cometToolFromClaude(tool: string, serverName: string): { readonly isComet: true; readonly toolName: string | undefined } | { readonly isComet: false } {
  const prefix = `mcp__${serverName}__`
  if (!tool.startsWith(prefix)) return { isComet: false }
  const name = tool.slice(prefix.length)
  return { isComet: true, toolName: name || undefined }
}

function blocksSession(tool: string, tools: ToolPolicyScope): boolean {
  const parsed = cometToolFromClaude(tool, tools.name)
  return parsed.isComet && cometToolPolicy(tools, parsed.toolName) === "prompt-once"
}

export function permissionItem(tool: string, input: Record<string, unknown>, options: RequestOptions, tools: ToolPolicyScope | string = DEFAULT_TOOLS): PermissionItem {
  const server = scope(tools)
  const command = typeof input.command === "string" && input.command.trim() ? input.command : undefined
  const detail = command ?? proposedPlan(tool, input) ?? options.title ?? options.description ?? options.decisionReason ?? summary(tool, input, server.name)
  const reason = stripVTControlCharacters(options.decisionReason ?? "").trim()
  return {
    type: "permission",
    id: `permission:${options.toolUseID}`,
    requestId: options.toolUseID,
    tool,
    kind: KINDS[tool.toLowerCase()] ?? "permission",
    detail,
    ...(reason && reason !== detail ? { reason } : {}),
    allowSession: !options.suppressAlwaysAllowRule && !blocksSession(tool, server),
  }
}

function summary(tool: string, input: Record<string, unknown>, serverName: string): string {
  const prefix = `mcp__${serverName}__`
  const detail = tool.startsWith(prefix) ? cometToolDetail(tool.slice(prefix.length), input, SUMMARY_LENGTH) : undefined
  if (detail) return detail
  const path = ["file_path", "path", "filename"].map((key) => input[key]).find((value) => typeof value === "string")
  const text = typeof path === "string" ? path : JSON.stringify(input)
  return `${tool}: ${text.length > SUMMARY_LENGTH ? `${textStart(text, SUMMARY_LENGTH - 3)}...` : text}`
}

export function permissionResult(
  answer: PermissionAnswer,
  tool: string,
  input: Record<string, unknown>,
  suggestions: readonly PermissionUpdate[] | undefined,
  tools: ToolPolicyScope | string = DEFAULT_TOOLS,
): PermissionResult {
  if (answer === "allow") return { behavior: "allow", updatedInput: input }
  if (answer === "allow-session") {
    return blocksSession(tool, scope(tools))
      ? { behavior: "allow", updatedInput: input }
      : { behavior: "allow", updatedInput: input, updatedPermissions: sessionRules(tool, suggestions) }
  }
  if (answer === "cancel") return { behavior: "deny", message: "The user cancelled this tool call.", interrupt: true }
  return { behavior: "deny", message: "The user declined this tool call." }
}

export function keptApprovals(approvals: readonly PermissionUpdate[]): { readonly allowedTools: string[]; readonly additionalDirectories: string[] } {
  const allowedTools = approvals.flatMap((update) => (update.type === "addRules" && update.behavior === "allow" ? update.rules.map(ruleText) : []))
  const additionalDirectories = approvals.flatMap((update) => (update.type === "addDirectories" ? update.directories : []))
  return { allowedTools, additionalDirectories }
}

const ruleText = ({ toolName, ruleContent }: { toolName: string; ruleContent?: string }) => (ruleContent ? `${toolName}(${ruleContent})` : toolName)

function sessionRules(tool: string, suggestions: readonly PermissionUpdate[] | undefined): PermissionUpdate[] {
  const rules = (suggestions ?? []).map((suggestion) => ({ ...suggestion, destination: "session" as const }))
  return rules.length ? rules : [{ type: "addRules", rules: [{ toolName: tool }], behavior: "allow", destination: "session" }]
}

export function questionItem(input: Record<string, unknown>, requestId: string): QuestionItem {
  const raw = Array.isArray(input.questions) ? (input.questions as Record<string, unknown>[]) : []
  const questions = raw.flatMap((entry, index): Question[] => {
    const question = typeof entry?.question === "string" ? entry.question.trim() : ""
    if (!question) return []
    const header = typeof entry.header === "string" && entry.header.trim() ? entry.header.trim() : `Question ${index + 1}`
    const options = (Array.isArray(entry.options) ? (entry.options as Record<string, unknown>[]) : []).flatMap((option) => {
      const label = typeof option?.label === "string" ? option.label.trim() : ""
      const description = typeof option?.description === "string" ? option.description.trim() : ""
      return label ? [{ label, ...(description && description !== label ? { description } : {}) }] : []
    })
    return [{ header, question, options, multiSelect: entry.multiSelect === true }]
  })
  return { type: "question", id: `question:${requestId}`, requestId, questions }
}

export function questionResult(input: Record<string, unknown>, answers: Readonly<Record<string, string>> | undefined): PermissionResult {
  if (!answers) return { behavior: "deny", message: "The user dismissed the questions without answering." }
  return { behavior: "allow", updatedInput: { ...input, answers } }
}
