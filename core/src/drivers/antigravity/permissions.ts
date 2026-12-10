import type { PermissionAnswer, PermissionKind, Question, ThreadItem } from "@comet/protocol"
import { cometToolDetail, cometToolPolicy, type McpEndpoint } from "../../engine/driver"
import { isRecord, trimString } from "../../platform/text"
import type { ElicitationRequest, ElicitationResponse, ElicitationValue, PermissionOptionKind, PermissionRequest, PermissionResponse, ToolCall, ToolKind } from "./protocol"
import { cometToolName, isCometServerCall, type ToolReader } from "./tools"

type ToolPolicyScope = Pick<McpEndpoint, "name" | "autoApprovedTools">
export const CANCELLED: PermissionResponse = { outcome: { outcome: "cancelled" } }
const DEFAULT_TOOLS: ToolPolicyScope = { name: "comet", autoApprovedTools: [] }
const KINDS: Partial<Record<ToolKind, PermissionKind>> = { execute: "command", edit: "file-change", delete: "file-change", move: "file-change", read: "file-read", search: "file-read" }
const ANSWER_OPTIONS: Record<Exclude<PermissionAnswer, "cancel">, readonly PermissionOptionKind[]> = { allow: ["allow_once"], "allow-session": ["allow_always", "allow_once"], decline: ["reject_once"] }
const scope = (tools: ToolPolicyScope | string | undefined): ToolPolicyScope => (typeof tools === "string" ? { name: tools, autoApprovedTools: [] } : (tools ?? DEFAULT_TOOLS))
const blocksSession = (call: ToolCall, tools: ToolPolicyScope) => isCometServerCall(call, tools.name) && cometToolPolicy(tools, cometToolName(call, tools.name)) === "prompt-once"
const selected = (option: PermissionRequest["options"][number] | undefined): PermissionResponse => (option ? { outcome: { outcome: "selected", optionId: option.optionId } } : CANCELLED)
const questionText = (r: PermissionRequest) => r.toolCall.title?.trim() || "Choose an option."
const choiceLabel = (o: PermissionRequest["options"][number]) => o.name.trim() || o.optionId

export function permissionItem(request: PermissionRequest, reader: ToolReader, tools?: ToolPolicyScope | string): Extract<ThreadItem, { type: "permission" }> {
  const call = request.toolCall, title = call.title?.trim() || "Run a tool", server = scope(tools)
  const ownDetail = isCometServerCall(call, server.name) ? cometToolDetail(cometToolName(call, server.name), call.rawInput) : undefined
  return {
    type: "permission", id: `permission:${call.toolCallId}`, requestId: call.toolCallId, tool: title,
    kind: (call.kind && KINDS[call.kind]) ?? "permission", detail: ownDetail ?? reader.command(call) ?? call.locations?.[0]?.path ?? title,
    allowSession: !blocksSession(call, server) && request.options.some((o) => o.kind === "allow_always"),
  }
}

export function permissionResponse(request: PermissionRequest, answer: PermissionAnswer, tools?: ToolPolicyScope | string): PermissionResponse {
  if (answer === "cancel") return CANCELLED
  const effective = answer === "allow-session" && blocksSession(request.toolCall, scope(tools)) ? "allow" : answer
  return selected(ANSWER_OPTIONS[effective].map((k) => request.options.find((o) => o.kind === k)).find(Boolean))
}

export const questionItem = (request: PermissionRequest): Extract<ThreadItem, { type: "question" }> => ({
  type: "question", id: `question:${request.toolCall.toolCallId}`, requestId: request.toolCall.toolCallId,
  questions: [{ header: "Question", question: questionText(request), options: request.options.map((o) => ({ label: choiceLabel(o) })), multiSelect: false }],
})
export const questionResponse = (request: PermissionRequest, answers: Readonly<Record<string, string>> | undefined) =>
  selected(request.options.find((o) => choiceLabel(o) === answers?.[questionText(request)]))

export interface FormQuestions { readonly questions: readonly Question[]; respond(answers: Readonly<Record<string, string>>): ElicitationResponse }
type Property = { readonly type?: unknown; readonly title?: unknown; readonly description?: unknown; readonly enum?: unknown; readonly oneOf?: unknown; readonly anyOf?: unknown; readonly items?: unknown }
interface Field { readonly id: string; readonly number: number; readonly question: Question; readonly values: ReadonlyMap<string, string>; readonly other?: string }

export function readForm(request: ElicitationRequest): FormQuestions | undefined {
  const properties = request.requestedSchema?.properties
  if (request.mode !== "form" || !isRecord(properties)) return undefined
  const ids = Object.keys(properties), fields: Field[] = []
  for (const id of ids) {
    if (id.endsWith("_other") && ids.includes(id.slice(0, -6))) continue
    const num = /^q(\d+)$/.exec(id)?.[1], prop = properties[id] as Property | undefined
    if (num === undefined || !isRecord(prop)) return undefined
    const multiSelect = prop.type === "array"
    const choices = multiSelect ? choicesOf(prop.items as Property | undefined) : prop.type === "string" ? choicesOf(prop) : undefined
    if (!choices?.length || new Set(choices.map((c) => c.label)).size !== choices.length) return undefined
    const title = trimString(prop.title), description = trimString(prop.description), other = `${id}_other`, otherProp = properties[other]
    const hasOther = isRecord(otherProp) && otherProp.type === "string" && !("enum" in otherProp) && !("oneOf" in otherProp)
    fields.push({
      id, number: Number(num), ...(hasOther ? { other } : {}), values: new Map(choices.map((c) => [c.label, c.value])),
      question: { header: description && title ? title : "", question: description ?? title ?? request.message.trim(), options: choices.map(({ label, description: d }) => ({ label, ...(d ? { description: d } : {}) })), multiSelect },
    })
  }
  if (!fields.length) return undefined
  fields.sort((a, b) => a.number - b.number)
  const seen = new Set<string>(), required = new Set(request.requestedSchema?.required ?? [])
  const asked = fields.map((f, i) => {
    const q = seen.has(f.question.question) ? `${f.question.question} (${i + 1})` : f.question.question
    seen.add(q)
    return { ...f, question: { ...f.question, header: f.question.header || `Question ${i + 1}`, question: q } }
  })
  return {
    questions: asked.map((f) => f.question),
    respond(answers) {
      const content: Record<string, ElicitationValue> = {}
      for (const f of asked) {
        const answer = answers[f.question.question]?.trim(), picked = answer ? labelsIn(answer, f) : undefined
        if (picked) content[f.id] = f.question.multiSelect ? picked.map((l) => f.values.get(l)!) : f.values.get(picked[0]!)!
        else if (answer && f.other) content[f.other] = answer
        else if (required.has(f.id)) return { action: "cancel" }
      }
      return { action: "accept", content }
    },
  }
}

function choicesOf(prop: Property | undefined): { label: string; value: string; description?: string }[] | undefined {
  if (!isRecord(prop)) return undefined
  if (Array.isArray(prop.enum)) return prop.enum.every((v): v is string => typeof v === "string") ? prop.enum.map((v) => ({ label: v, value: v })) : undefined
  const titled = prop.oneOf ?? prop.anyOf
  if (!Array.isArray(titled)) return undefined
  const out = titled.map((e: { const?: unknown; title?: unknown; description?: unknown }) =>
    typeof e?.const === "string" ? { label: trimString(e.title) ?? e.const, value: e.const, ...(trimString(e.description) ? { description: trimString(e.description) } : {}) } : undefined,
  )
  return out.every((c) => c !== undefined) ? out : undefined
}

function labelsIn(answer: string, field: Field): string[] | undefined {
  if (field.values.has(answer)) return [answer]
  if (!field.question.multiSelect) return undefined
  for (const label of field.values.keys()) {
    if (!answer.startsWith(`${label}, `)) continue
    const rest = labelsIn(answer.slice(label.length + 2), field)
    if (rest) return [label, ...rest]
  }
  return undefined
}
