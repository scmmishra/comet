import type { PermissionAnswer, PermissionKind, PermissionMode, ThreadItem } from "@comet/protocol"
import { clampCometAnswer, cometToolPolicy, type McpEndpoint } from "../../engine/driver"
import { relativeTo } from "../../engine/steps"
import type { RequestId } from "../../platform/json-rpc"
import { textStart } from "../../platform/text"
import { changedPaths, scriptOfWords, shellScript } from "./items"

// Under `never`, Codex declines every MCP prompt itself, so Full access asks for MCP prompts only and Comet accepts them.
const FULL_ACCESS_APPROVAL = { granular: { mcp_elicitations: true, request_permissions: false, rules: false, sandbox_approval: false, skill_approval: false } } as const
const WORKSPACE_WRITE = { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } as const
const SANDBOX_MODES = { readOnly: "read-only", workspaceWrite: "workspace-write", dangerFullAccess: "danger-full-access" } as const
const SUPERVISED = { approvalPolicy: "untrusted", approvalsReviewer: "user", sandboxPolicy: { type: "readOnly", networkAccess: false } } as const
const POLICIES = {
  plan: SUPERVISED,
  default: SUPERVISED,
  acceptEdits: { approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: WORKSPACE_WRITE },
  auto: { approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandboxPolicy: WORKSPACE_WRITE },
  bypassPermissions: { approvalPolicy: FULL_ACCESS_APPROVAL, approvalsReviewer: "user", sandboxPolicy: { type: "dangerFullAccess" } },
} as const satisfies Record<PermissionMode, unknown>
export const acceptsPrompts = (mode: PermissionMode) => POLICIES[mode].approvalPolicy === FULL_ACCESS_APPROVAL
export const runPolicy = (mode: PermissionMode) => POLICIES[mode]
export const threadPolicy = (mode: PermissionMode) => { const { approvalPolicy, approvalsReviewer, sandboxPolicy } = POLICIES[mode]; return { approvalPolicy, approvalsReviewer, sandbox: SANDBOX_MODES[sandboxPolicy.type] } }

const DECISIONS: Record<PermissionAnswer, string> = { allow: "accept", "allow-session": "acceptForSession", decline: "decline", cancel: "cancel" }
const REVIEW_DECISIONS: Record<PermissionAnswer, unknown> = { allow: "approved", "allow-session": "approved_for_session", decline: { denied: { rejection: "The user declined." } }, cancel: "abort" }
const ACCESS_WORDS = { write: "writing to", read: "reading", deny: "no access to" } as const
const SPECIAL_PATHS: Record<string, string> = { root: "/ (the whole disk)", minimal: "the minimal system paths", tmpdir: "the temporary folder", slash_tmp: "/tmp" }
const ONCE = /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i

type PermissionItem = Extract<ThreadItem, { type: "permission" }>; type QuestionItem = Extract<ThreadItem, { type: "question" }>
type Answers = Readonly<Record<string, string>> | undefined; type Access = keyof typeof ACCESS_WORDS
type Params = Record<string, unknown> & { readonly itemId?: string; readonly reason?: string | null }
export type CodexRequest =
  | { readonly item: PermissionItem; readonly reply: (answer: PermissionAnswer) => unknown; readonly dismissed: unknown; readonly interruptsOnCancel?: boolean }
  | { readonly item: QuestionItem; readonly reply: (answers: Answers) => unknown; readonly dismissed: unknown }
export const asksApproval = (request: CodexRequest): request is Extract<CodexRequest, { item: PermissionItem }> => request.item.type === "permission"

const decide = (a: PermissionAnswer) => ({ decision: DECISIONS[a] }), review = (a: PermissionAnswer) => ({ decision: REVIEW_DECISIONS[a] })
const lines = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join("\n")
const runsIn = (dir: string, cwd: unknown) => (typeof cwd === "string" && cwd && cwd !== dir ? `Runs in ${relativeTo(dir, cwd)}` : undefined)
const writeAccess = (root: unknown) => (typeof root === "string" && root.trim() ? `Write access to ${root.trim()} for the session` : undefined)
function ask(requestId: string, tool: string, kind: PermissionKind, detail: string, reason: string | null | undefined, reply: (a: PermissionAnswer) => unknown, { interruptsOnCancel = false, allowSession = true } = {}): CodexRequest {
  const why = reason?.trim()
  const item: PermissionItem = { type: "permission", id: `permission:${requestId}`, requestId, tool, kind, detail, ...(why && why !== detail ? { reason: why } : {}), allowSession }
  return { item, reply, dismissed: reply("decline"), ...(interruptsOnCancel ? { interruptsOnCancel: true } : {}) }
}

export function readRequest(method: string, params: Params, dir: string, rpcId: RequestId, files: (itemId: string) => readonly string[] | undefined, accept: boolean, tools?: McpEndpoint): CodexRequest | { readonly answer: unknown } | undefined {
  switch (method) {
    case "item/commandExecution/requestApproval": {
      const target = params.networkApprovalContext as { host: string; protocol: string } | null | undefined
      if (accept && target == null && !((params.proposedNetworkPolicyAmendments as readonly unknown[] | null)?.length)) return { answer: decide("allow") }
      const cmd = (typeof params.command === "string" ? shellScript(params.command) : "") || "Run a command"
      return ask(String(params.approvalId ?? params.itemId), "Bash", "command", lines(cmd, runsIn(dir, params.cwd), target && `Network access to ${target.host} (${target.protocol})`), params.reason, decide)
    }
    case "item/fileChange/requestApproval": return ask(String(params.itemId), "Edit", "file-change", lines(files(String(params.itemId))?.join(", ") || params.reason || "Change files", writeAccess(params.grantRoot)), params.reason, decide)
    case "item/permissions/requestApproval": return permissionsRequest(params as Params & { permissions: Permissions })
    case "item/tool/requestUserInput": {
      const requestId = String(params.itemId), asked = params.questions as readonly { id: string; header: string; question: string; options: readonly { label: string; description: string }[] | null }[]
      const questions = asked.map((q) => ({ id: q.id, header: q.header, question: q.question, options: (q.options ?? []).map(({ label, description }) => ({ label, ...(description && description !== label ? { description } : {}) })), multiSelect: false }))
      const reply = (answers: Answers) => ({ answers: Object.fromEntries(asked.map((q) => [q.id, { answers: answers?.[q.id] !== undefined ? [answers[q.id]] : [] }])) })
      return { item: { type: "question", id: `question:${requestId}`, requestId, questions }, reply, dismissed: reply(undefined) }
    }
    case "execCommandApproval": return ask(String(params.approvalId ?? params.callId), "Bash", "command", lines(scriptOfWords(params.command as string[]), runsIn(dir, params.cwd)), params.reason, review)
    case "applyPatchApproval": {
      const changes = Object.entries((params.fileChanges as Record<string, { move_path?: string | null }> | null) ?? {}).map(([path, kind]) => ({ path, kind }))
      return ask(String(params.callId), "Edit", "file-change", lines(changedPaths(dir, changes).join(", ") || "Change files", writeAccess(params.grantRoot)), params.reason, review)
    }
    case "mcpServer/elicitation/request": return elicitationRequest(params as Params & Elicitation, rpcId, accept, tools)
    default: return undefined
  }
}

interface Permissions { readonly network: { readonly enabled: boolean | null } | null; readonly fileSystem: { readonly read: readonly string[] | null; readonly write: readonly string[] | null; readonly entries?: readonly { readonly access: Access; readonly path: FileSystemPath }[] } | null }
type FileSystemPath = { readonly type: "path"; readonly path: string } | { readonly type: "glob_pattern"; readonly pattern: string } | { readonly type: "special"; readonly value: { readonly kind: string; readonly path?: string; readonly subpath?: string | null } }

function permissionsRequest(params: Params & { permissions: Permissions }): CodexRequest {
  const { network, fileSystem } = params.permissions, paths: Record<Access, Set<string>> = { write: new Set(fileSystem?.write ?? []), read: new Set(fileSystem?.read ?? []), deny: new Set() }
  for (const { access, path } of fileSystem?.entries ?? []) paths[access]?.add(path.type === "path" ? path.path : path.type === "glob_pattern" ? path.pattern : SPECIAL_PATHS[path.value.kind] ?? ([path.value.kind === "project_roots" ? "the project roots" : path.value.path, path.value.subpath].filter(Boolean).join("/") || "an unknown path"))
  const asked = [network?.enabled ? "network access" : undefined, ...(Object.keys(ACCESS_WORDS) as Access[]).map((a) => (paths[a].size ? `${ACCESS_WORDS[a]} ${[...paths[a]].join(", ")}` : undefined))].filter(Boolean)
  const granted = { ...(network ? { network } : {}), ...(fileSystem ? { fileSystem } : {}) }
  return ask(String(params.itemId), "Permissions", "permission", asked.length ? `Allow ${asked.join(" and ")}` : "Allow more access", params.reason, (a) => ({ permissions: a === "allow" || a === "allow-session" ? granted : {}, scope: a === "allow-session" ? "session" : "turn" }), { interruptsOnCancel: true })
}

interface FormField { readonly type?: string | null; readonly title?: string | null; readonly description?: string | null; readonly default?: unknown; readonly enum?: readonly string[] | null; readonly oneOf?: readonly { readonly const: string }[] | null }
interface Elicitation { readonly serverName: string; readonly mode: string; readonly message?: string; readonly _meta?: { readonly persist?: string | readonly string[] | null; readonly tool_name?: string | null } | null; readonly requestedSchema?: { readonly properties?: Readonly<Record<string, FormField>>; readonly required?: readonly string[] | null } }
const choices = (f: FormField) => (f.oneOf ? f.oneOf.map((o) => o.const) : (f.enum ?? [])), forSession = (v: string) => v.toLowerCase().includes("session"), keeps = (v: string) => forSession(v) || /always|permanent|forever|persistent/i.test(v)

function elicitationRequest(asked: Elicitation, rpcId: RequestId, accept: boolean, tools?: McpEndpoint): CodexRequest | { readonly answer: unknown } {
  if (asked.mode === "url") return { answer: elicitationReply(asked, "cancel") }
  if (accept) return { answer: elicitationReply(asked, "allow") }
  const toolName = asked._meta?.tool_name?.trim() || /\b(?:run(?:\s+tool)?)\s+"?([a-z0-9_]+)"?/i.exec(asked.message ?? "")?.[1]
  const policy = tools !== undefined && asked.serverName === tools.name ? cometToolPolicy(tools, toolName) : undefined
  if (policy === "auto-approve") return { answer: elicitationReply(asked, "allow") }
  const blockSession = policy === "prompt-once", persist = asked._meta?.persist
  const offered = [...(typeof persist === "string" ? [persist] : (persist ?? [])), ...Object.values(asked.requestedSchema?.properties ?? {}).flatMap(choices)]
  const allowSession = !blockSession && offered.some(forSession) && elicitationReply(asked, "allow-session").action === "accept"
  return ask(`elicitation:${rpcId}`, asked.serverName, "permission", textStart(asked.message?.trim() || `Allow ${asked.serverName} to run a tool`, 400), undefined, (a) => elicitationReply(asked, clampCometAnswer(blockSession, a)), { interruptsOnCancel: true, allowSession })
}

function elicitationReply(asked: Elicitation, answer: PermissionAnswer): { action: string; content: Record<string, unknown> | null; _meta: { persist: string } | null } {
  if (answer === "decline" || answer === "cancel") return { action: answer, content: null, _meta: null }
  const session = answer === "allow-session"
  const content = Object.fromEntries(Object.entries(asked.requestedSchema?.properties ?? {}).flatMap(([name, field]) => {
    const chosen = choices(field).find((v) => (session ? forSession(v) : ONCE.test(v.trim()) && !keeps(v)))
    const keepsField = name.toLowerCase() === "persist" || [name, field.title ?? "", field.description ?? ""].some(keeps)
    // T3 Code reads such a field as keeping the approval for good, which Comet never asks for.
    const value = chosen ?? (field.type === "boolean" && keepsField ? false : field.default)
    return value == null ? [] : [[name, value] as const]
  }))
  return asked.requestedSchema?.required?.some((name) => !Object.hasOwn(content, name)) ? elicitationReply(asked, "cancel") : { action: "accept", content, _meta: session ? { persist: "session" } : null }
}
