import type { PermissionMode } from "@comet/protocol"

export interface RunPolicy {
  readonly approvalPolicy: "untrusted" | "on-request" | typeof FULL_ACCESS_APPROVAL
  readonly approvalsReviewer: "user" | "auto_review"
  readonly sandboxPolicy:
    | { readonly type: "readOnly"; readonly networkAccess: boolean }
    | { readonly type: "workspaceWrite"; readonly writableRoots: readonly string[]; readonly networkAccess: boolean; readonly excludeTmpdirEnvVar: boolean; readonly excludeSlashTmp: boolean }
    | { readonly type: "dangerFullAccess" }
}

// Under `never`, Codex declines every MCP prompt itself, so Full access asks for MCP prompts only and Comet accepts them.
const FULL_ACCESS_APPROVAL = { granular: { mcp_elicitations: true, request_permissions: false, rules: false, sandbox_approval: false, skill_approval: false } } as const

const WORKSPACE_WRITE = { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } as const

const POLICIES: Record<PermissionMode, RunPolicy> = {
  default: { approvalPolicy: "untrusted", approvalsReviewer: "user", sandboxPolicy: { type: "readOnly", networkAccess: false } },
  acceptEdits: { approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: WORKSPACE_WRITE },
  auto: { approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandboxPolicy: WORKSPACE_WRITE },
  bypassPermissions: { approvalPolicy: FULL_ACCESS_APPROVAL, approvalsReviewer: "user", sandboxPolicy: { type: "dangerFullAccess" } },
}

export const acceptsPrompts = (mode: PermissionMode) => POLICIES[mode].approvalPolicy === FULL_ACCESS_APPROVAL

const SANDBOX_MODES = { readOnly: "read-only", workspaceWrite: "workspace-write", dangerFullAccess: "danger-full-access" } as const

export const runPolicy = (mode: PermissionMode): RunPolicy => POLICIES[mode]

export function threadPolicy(mode: PermissionMode) {
  const { approvalPolicy, approvalsReviewer, sandboxPolicy } = POLICIES[mode]
  return { approvalPolicy, approvalsReviewer, sandbox: SANDBOX_MODES[sandboxPolicy.type] }
}
