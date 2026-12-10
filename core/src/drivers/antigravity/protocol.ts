
export const PROTOCOL_VERSION = 1

export const AUTH_REQUIRED = -32000

export type ContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "resource_link" | "resource" | "audio" }

export interface ClientInfo {
  readonly name: string
  readonly version: string
}

export interface InitializeResult {
  readonly agentCapabilities?: { readonly _meta?: Readonly<Record<string, unknown>> | null } | null
}

export interface McpServer {
  readonly type: "http"
  readonly name: string
  readonly url: string
  readonly headers: readonly { readonly name: string; readonly value: string }[]
}

export interface SelectChoice {
  readonly value: string
  readonly name: string
  readonly description?: string | null
}

export interface ConfigOption {
  readonly id: string
  readonly name: string
  readonly category?: string | null
  readonly type: "select" | "boolean"
  readonly currentValue: string | boolean
  readonly options?: readonly (SelectChoice | { readonly group: string; readonly options: readonly SelectChoice[] })[]
}

export interface SessionSetup {
  readonly sessionId?: string
  readonly configOptions?: readonly ConfigOption[] | null
  readonly modes?: { readonly currentModeId: string; readonly availableModes?: readonly { readonly id: string }[] | null } | null
}

export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled"

export type ToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other"
export type ToolStatus = "pending" | "in_progress" | "completed" | "failed"

export type ToolContent =
  | { readonly type: "content"; readonly content: ContentBlock }
  | { readonly type: "diff"; readonly path: string; readonly oldText?: string | null; readonly newText: string }
  | { readonly type: "terminal"; readonly terminalId: string }

export interface ToolCall {
  readonly toolCallId: string
  readonly title?: string | null
  readonly kind?: ToolKind | null
  readonly status?: ToolStatus | null
  readonly content?: readonly ToolContent[] | null
  readonly locations?: readonly { readonly path: string }[] | null
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly _meta?: Readonly<Record<string, unknown>> | null
}

export interface AvailableCommand {
  readonly name: string
  readonly description: string
  readonly input?: { readonly hint: string } | null
}

export type SessionUpdate =
  | { readonly sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk"; readonly content: ContentBlock }
  | ({ readonly sessionUpdate: "tool_call" | "tool_call_update" } & ToolCall)
  | {
      readonly sessionUpdate: "compaction_update"
      readonly compactionId: string
      readonly status: string
      readonly summary?: readonly ContentBlock[] | null
      readonly error?: string | null
      readonly _meta?: Readonly<Record<string, unknown>> | null
    }
  | {
      readonly sessionUpdate: "compaction_summary_chunk"
      readonly compactionId: string
      readonly content: ContentBlock
      readonly _meta?: Readonly<Record<string, unknown>> | null
    }
  | { readonly sessionUpdate: "usage_update"; readonly used: number; readonly size: number }
  | { readonly sessionUpdate: "config_option_update"; readonly configOptions: readonly ConfigOption[] }
  | { readonly sessionUpdate: "current_mode_update"; readonly currentModeId: string }
  | { readonly sessionUpdate: "available_commands_update"; readonly availableCommands: readonly AvailableCommand[] }
  | { readonly sessionUpdate: "plan" | "session_info_update" }

export interface SessionNotification {
  readonly sessionId: string
  readonly update: SessionUpdate
}

export type PermissionOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always"

export interface PermissionOption {
  readonly optionId: string
  readonly name: string
  readonly kind: PermissionOptionKind
}

export interface PermissionRequest {
  readonly sessionId: string
  readonly toolCall: ToolCall
  readonly options: readonly PermissionOption[]
}

export interface PermissionResponse {
  readonly outcome: { readonly outcome: "cancelled" } | { readonly outcome: "selected"; readonly optionId: string }
}

export interface ElicitationRequest {
  readonly sessionId?: string
  readonly toolCallId?: string | null
  readonly mode: string
  readonly message: string
  readonly requestedSchema?: { readonly properties?: Readonly<Record<string, unknown>> | null; readonly required?: readonly string[] | null } | null
}

export type ElicitationValue = string | number | boolean | readonly string[]

export type ElicitationResponse = { readonly action: "accept"; readonly content: Readonly<Record<string, ElicitationValue>> } | { readonly action: "decline" | "cancel" }
