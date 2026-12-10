import type { PermissionAnswer, PermissionKind, ThreadItem } from "@comet/protocol"
import { cometToolDetail, cometToolPolicy, type McpEndpoint } from "../../engine/driver"
import { cometToolName, isCometServerCall } from "./normalize"
import type { PermissionOptionKind, PermissionRequest, PermissionResponse, ToolCall, ToolKind } from "./protocol"
import type { ToolReader } from "./tools"

type PermissionItem = Extract<ThreadItem, { type: "permission" }>
type QuestionItem = Extract<ThreadItem, { type: "question" }>

export const CANCELLED: PermissionResponse = { outcome: { outcome: "cancelled" } }

const KINDS: Partial<Record<ToolKind, PermissionKind>> = {
  execute: "command",
  edit: "file-change",
  delete: "file-change",
  move: "file-change",
  read: "file-read",
  search: "file-read",
}

const ANSWER_OPTIONS: Record<Exclude<PermissionAnswer, "cancel">, readonly PermissionOptionKind[]> = {
  allow: ["allow_once"],
  "allow-session": ["allow_always", "allow_once"],
  decline: ["reject_once"],
}

type ToolPolicyScope = Pick<McpEndpoint, "name" | "autoApprovedTools">
const DEFAULT_TOOLS: ToolPolicyScope = { name: "comet", autoApprovedTools: [] }

const scope = (tools: ToolPolicyScope | string | undefined): ToolPolicyScope =>
  typeof tools === "string" ? { name: tools, autoApprovedTools: [] } : (tools ?? DEFAULT_TOOLS)

function blocksSession(call: ToolCall, tools: ToolPolicyScope): boolean {
  return isCometServerCall(call, tools.name) && cometToolPolicy(tools, cometToolName(call, tools.name)) === "prompt-once"
}

export function permissionItem(request: PermissionRequest, reader: ToolReader, tools?: ToolPolicyScope | string): PermissionItem {
  const call = request.toolCall
  const title = call.title?.trim() || "Run a tool"
  const server = scope(tools)
  const ownDetail = isCometServerCall(call, server.name) ? cometToolDetail(cometToolName(call, server.name), call.rawInput) : undefined
  return {
    type: "permission",
    id: `permission:${call.toolCallId}`,
    requestId: call.toolCallId,
    tool: title,
    kind: (call.kind && KINDS[call.kind]) ?? "permission",
    detail: ownDetail ?? reader.command(call) ?? call.locations?.[0]?.path ?? title,
    allowSession: !blocksSession(call, server) && request.options.some((option) => option.kind === "allow_always"),
  }
}

export function permissionResponse(request: PermissionRequest, answer: PermissionAnswer, tools?: ToolPolicyScope | string): PermissionResponse {
  if (answer === "cancel") return CANCELLED
  const effective = answer === "allow-session" && blocksSession(request.toolCall, scope(tools)) ? "allow" : answer
  for (const kind of ANSWER_OPTIONS[effective]) {
    const option = request.options.find((found) => found.kind === kind)
    if (option) return { outcome: { outcome: "selected", optionId: option.optionId } }
  }
  return CANCELLED
}

export function questionItem(request: PermissionRequest): QuestionItem {
  const call = request.toolCall
  return {
    type: "question",
    id: `question:${call.toolCallId}`,
    requestId: call.toolCallId,
    questions: [{ header: "Question", question: questionText(request), options: request.options.map((option) => ({ label: choiceLabel(option) })), multiSelect: false }],
  }
}

export function questionResponse(request: PermissionRequest, answers: Readonly<Record<string, string>> | undefined): PermissionResponse {
  const chosen = answers?.[questionText(request)]
  const option = request.options.find((found) => choiceLabel(found) === chosen)
  return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : CANCELLED
}

const questionText = (request: PermissionRequest) => request.toolCall.title?.trim() || "Choose an option."

const choiceLabel = (option: PermissionRequest["options"][number]) => option.name.trim() || option.optionId
