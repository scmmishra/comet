import type { PermissionAnswer, PermissionKind, Question, ThreadItem } from "@comet/protocol"
import { cometToolPolicy, type McpEndpoint } from "../../engine/driver"
import { textStart } from "../../platform/text"
import type { RequestId } from "../../platform/json-rpc"
import { relativeTo } from "../../engine/steps"
import { changedPaths } from "./items"
import { scriptOfWords, shellScript } from "./shell"

const DECISIONS: Record<PermissionAnswer, string> = { allow: "accept", "allow-session": "acceptForSession", decline: "decline", cancel: "cancel" }
const REVIEW_DECISIONS: Record<PermissionAnswer, unknown> = { allow: "approved", "allow-session": "approved_for_session", decline: { denied: { rejection: "The user declined." } }, cancel: "abort" }
const ELICITATION = "mcpServer/elicitation/request"
const MAX_DETAIL = 400

type PermissionItem = Extract<ThreadItem, { type: "permission" }>
type QuestionItem = Extract<ThreadItem, { type: "question" }>
type Answers = Readonly<Record<string, string>> | undefined

export type CodexRequest =
  | { readonly item: PermissionItem; readonly reply: (answer: PermissionAnswer) => unknown; readonly dismissed: unknown; readonly interruptsOnCancel?: boolean }
  | { readonly item: QuestionItem; readonly reply: (answers: Answers) => unknown; readonly dismissed: unknown }

interface AnsweredRequest {
  readonly answer: unknown
}

export const asksApproval = (request: CodexRequest): request is Extract<CodexRequest, { item: PermissionItem }> => request.item.type === "permission"

const decide = (answer: PermissionAnswer) => ({ decision: DECISIONS[answer] })
const review = (answer: PermissionAnswer) => ({ decision: REVIEW_DECISIONS[answer] })

type Params = Record<string, unknown> & { readonly itemId?: string; readonly reason?: string | null }

export function readRequest(
  method: string,
  params: Params,
  dir: string,
  rpcId: RequestId,
  files: (itemId: string) => readonly string[] | undefined,
  accept: boolean,
  tools?: McpEndpoint,
): CodexRequest | AnsweredRequest | undefined {
  switch (method) {
    case "item/commandExecution/requestApproval": {
      const ask = params as Params & NetworkAsk
      if (accept && !asksNetwork(ask)) return { answer: decide("allow") }
      const command = (typeof params.command === "string" ? shellScript(params.command) : "") || "Run a command"
      const target = ask.networkApprovalContext
      const detail = lines(command, runsIn(dir, params.cwd), target && `Network access to ${target.host} (${target.protocol})`)
      return asking(permission(String(params.approvalId ?? params.itemId), "Bash", "command", detail, params.reason), decide)
    }
    case "item/fileChange/requestApproval": {
      const paths = files(String(params.itemId))?.join(", ") || params.reason || "Change files"
      return asking(permission(String(params.itemId), "Edit", "file-change", lines(paths, writeAccess(params.grantRoot)), params.reason), decide)
    }
    case "item/permissions/requestApproval":
      return permissionsRequest(params as Params & { permissions: Permissions })
    case "item/tool/requestUserInput":
      return questionRequest(String(params.itemId), params.questions as readonly CodexQuestion[])
    case "execCommandApproval": {
      const command = scriptOfWords(params.command as string[])
      return asking(permission(String(params.approvalId ?? params.callId), "Bash", "command", lines(command, runsIn(dir, params.cwd)), params.reason), review)
    }
    case "applyPatchApproval": {
      const changes = Object.entries((params.fileChanges as Record<string, { move_path?: string | null }> | null) ?? {}).map(([path, kind]) => ({ path, kind }))
      const paths = changedPaths(dir, changes).join(", ") || "Change files"
      return asking(permission(String(params.callId), "Edit", "file-change", lines(paths, writeAccess(params.grantRoot)), params.reason), review)
    }
    case ELICITATION:
      return elicitationRequest(params as Params & Elicitation, rpcId, accept, tools)
    default:
      return undefined
  }
}

const lines = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join("\n")

const runsIn = (dir: string, cwd: unknown) => (typeof cwd === "string" && cwd && cwd !== dir ? `Runs in ${relativeTo(dir, cwd)}` : undefined)

const writeAccess = (root: unknown) => (typeof root === "string" && root.trim() ? `Write access to ${root.trim()} for the session` : undefined)

interface NetworkAsk {
  readonly networkApprovalContext?: { readonly host: string; readonly protocol: string } | null
  readonly proposedNetworkPolicyAmendments?: readonly unknown[] | null
}

const asksNetwork = (params: NetworkAsk) => params.networkApprovalContext != null || (params.proposedNetworkPolicyAmendments?.length ?? 0) > 0

const asking = (item: PermissionItem, reply: (answer: PermissionAnswer) => unknown, interruptsOnCancel = false): CodexRequest => ({
  item,
  reply,
  dismissed: reply("decline"),
  ...(interruptsOnCancel ? { interruptsOnCancel: true } : {}),
})

function permission(requestId: string, tool: string, kind: PermissionKind, detail: string, reason: string | null | undefined): PermissionItem {
  const why = reason?.trim()
  return { type: "permission", id: `permission:${requestId}`, requestId, tool, kind, detail, ...(why && why !== detail ? { reason: why } : {}), allowSession: true }
}

interface Permissions {
  readonly network: { readonly enabled: boolean | null } | null
  readonly fileSystem: FileSystemAsk | null
}

interface FileSystemAsk {
  readonly read: readonly string[] | null
  readonly write: readonly string[] | null
  readonly entries?: readonly { readonly access: Access; readonly path: FileSystemPath }[]
}

type Access = "read" | "write" | "deny"

type FileSystemPath =
  | { readonly type: "path"; readonly path: string }
  | { readonly type: "glob_pattern"; readonly pattern: string }
  | { readonly type: "special"; readonly value: SpecialPath }

type SpecialPath =
  | { readonly kind: "root" | "minimal" | "tmpdir" | "slash_tmp" }
  | { readonly kind: "project_roots"; readonly subpath: string | null }
  | { readonly kind: "unknown"; readonly path: string; readonly subpath: string | null }

const ACCESS_WORDS: Record<Access, string> = { write: "writing to", read: "reading", deny: "no access to" }

function permissionsRequest(params: Params & { permissions: Permissions }): CodexRequest {
  const { network, fileSystem } = params.permissions
  const paths = fileSystem ? askedPaths(fileSystem) : undefined
  const asked = [
    network?.enabled ? "network access" : undefined,
    ...(Object.keys(ACCESS_WORDS) as Access[]).map((access) => (paths?.[access].size ? `${ACCESS_WORDS[access]} ${[...paths[access]].join(", ")}` : undefined)),
  ].filter(Boolean)
  const detail = asked.length ? `Allow ${asked.join(" and ")}` : "Allow more access"
  return asking(
    permission(String(params.itemId), "Permissions", "permission", detail, params.reason),
    (answer) => {
      const allowed = answer === "allow" || answer === "allow-session"
      return { permissions: allowed ? granted(params.permissions) : {}, scope: answer === "allow-session" ? "session" : "turn" }
    },
    true,
  )
}

function askedPaths(fileSystem: FileSystemAsk): Record<Access, Set<string>> {
  const paths: Record<Access, Set<string>> = { write: new Set(fileSystem.write ?? []), read: new Set(fileSystem.read ?? []), deny: new Set() }
  for (const entry of fileSystem.entries ?? []) paths[entry.access]?.add(pathLabel(entry.path))
  return paths
}

function pathLabel(path: FileSystemPath): string {
  if (path.type === "path") return path.path
  if (path.type === "glob_pattern") return path.pattern
  const special = path.value
  switch (special.kind) {
    case "root":
      return "/ (the whole disk)"
    case "minimal":
      return "the minimal system paths"
    case "tmpdir":
      return "the temporary folder"
    case "slash_tmp":
      return "/tmp"
    case "project_roots":
      return ["the project roots", special.subpath].filter(Boolean).join("/")
    case "unknown":
      return [special.path, special.subpath].filter(Boolean).join("/") || "an unknown path"
  }
}

const granted = ({ network, fileSystem }: Permissions) => ({ ...(network ? { network } : {}), ...(fileSystem ? { fileSystem } : {}) })

interface CodexQuestion {
  readonly id: string
  readonly header: string
  readonly question: string
  readonly options: readonly { readonly label: string; readonly description: string }[] | null
}

function questionRequest(requestId: string, asked: readonly CodexQuestion[]): CodexRequest {
  const questions: Question[] = asked.map((entry) => ({
    id: entry.id,
    header: entry.header,
    question: entry.question,
    options: (entry.options ?? []).map(({ label, description }) => ({ label, ...(description && description !== label ? { description } : {}) })),
    multiSelect: false,
  }))
  const reply = (answers: Answers) => ({ answers: Object.fromEntries(asked.map((entry) => [entry.id, { answers: answers?.[entry.id] !== undefined ? [answers[entry.id]] : [] }])) })
  return { item: { type: "question", id: `question:${requestId}`, requestId, questions }, reply, dismissed: reply(undefined) }
}

interface Elicitation {
  readonly serverName: string
  readonly mode: string
  readonly message?: string
  readonly _meta?: { readonly persist?: string | readonly string[] | null; readonly tool_name?: string | null } | null
  readonly requestedSchema?: { readonly properties?: Readonly<Record<string, FormField>>; readonly required?: readonly string[] | null }
}

interface FormField {
  readonly type?: string | null
  readonly title?: string | null
  readonly description?: string | null
  readonly default?: unknown
  readonly enum?: readonly string[] | null
  readonly oneOf?: readonly { readonly const: string }[] | null
}

const ONCE = /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i

function elicitedCometTool(asked: Elicitation): string | undefined {
  const metaTool = asked._meta?.tool_name?.trim()
  if (metaTool) return metaTool
  const match = /\b(?:run(?:\s+tool)?)\s+"?([a-z0-9_]+)"?/i.exec(asked.message ?? "")
  return match?.[1]
}

function elicitationRequest(asked: Elicitation, rpcId: RequestId, accept: boolean, tools?: McpEndpoint): CodexRequest | AnsweredRequest {
  if (asked.mode === "url") return { answer: elicitationReply(asked, "cancel") }
  if (accept) return { answer: elicitationReply(asked, "allow") }
  const isCometServer = tools !== undefined && asked.serverName === tools.name
  const policy = isCometServer ? cometToolPolicy(tools, elicitedCometTool(asked)) : undefined
  if (policy === "auto-approve") return { answer: elicitationReply(asked, "allow") }
  const blockSession = policy === "prompt-once"
  const message = asked.message?.trim() || `Allow ${asked.serverName} to run a tool`
  const allowSession = !blockSession && keepsForSession(asked) && elicitationReply(asked, "allow-session").action === "accept"
  return asking(
    { ...permission(`elicitation:${rpcId}`, asked.serverName, "permission", textStart(message, MAX_DETAIL), undefined), allowSession },
    (answer) => elicitationReply(asked, blockSession && answer === "allow-session" ? "allow" : answer),
    true,
  )
}

function keepsForSession(asked: Elicitation): boolean {
  const persist = asked._meta?.persist
  const listed = typeof persist === "string" ? [persist] : (persist ?? [])
  const offered = Object.values(asked.requestedSchema?.properties ?? {}).flatMap(choices)
  return [...listed, ...offered].some(forSession)
}

function elicitationReply(asked: Elicitation, answer: PermissionAnswer) {
  if (answer === "decline" || answer === "cancel") return { action: answer, content: null, _meta: null }
  const session = answer === "allow-session"
  const content = Object.fromEntries(
    Object.entries(asked.requestedSchema?.properties ?? {}).flatMap(([name, field]) => {
      const chosen = choices(field).find((value) => (session ? forSession(value) : ONCE.test(value.trim()) && !keeps(value)))
      // T3 Code reads such a field as keeping the approval for good, which Comet never asks for.
      const value = chosen ?? (field.type === "boolean" && keepsField(name, field) ? false : field.default)
      return value === undefined || value === null ? [] : [[name, value] as const]
    }),
  )
  if (asked.requestedSchema?.required?.some((name) => !Object.hasOwn(content, name))) return elicitationReply(asked, "cancel")
  return { action: "accept", content, _meta: session ? { persist: "session" } : null }
}

const choices = (field: FormField) => (field.oneOf ? field.oneOf.map((option) => option.const) : (field.enum ?? []))

const forSession = (value: string) => value.toLowerCase().includes("session")

const keeps = (value: string) => forSession(value) || /always|permanent|forever|persistent/i.test(value)

const keepsField = (name: string, field: FormField) => name.toLowerCase() === "persist" || [name, field.title ?? "", field.description ?? ""].some(keeps)
