/**
 * The Agent Client Protocol's messages, as Comet reads and sends them. ACP is JSON-RPC 2.0 over an agent's
 * stdio. These types hold only the fields Comet uses. The schema is at agentclientprotocol.com.
 */

/** The protocol version Comet speaks. An agent answers with the version it chose. */
export const PROTOCOL_VERSION = 1

/** The error an agent answers with when it needs the user to sign in first. */
export const AUTH_REQUIRED = -32000

/** Part of a prompt or of a message. Comet sends text and images, and reads text. */
export type ContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "resource_link" | "resource" | "audio" }

/** Who the client is, which some agents read to decide what to offer it. */
export interface ClientInfo {
  readonly name: string
  readonly version: string
}

/** What `initialize` answers about the agent. `_meta` holds what an agent offers beyond ACP, under its own key. */
export interface InitializeResult {
  readonly agentCapabilities?: { readonly _meta?: Readonly<Record<string, unknown>> | null } | null
}

/** An MCP server the agent connects to for a session. Comet offers its tools over HTTP. */
export interface McpServer {
  readonly type: "http"
  readonly name: string
  readonly url: string
  readonly headers: readonly { readonly name: string; readonly value: string }[]
}

/** One choice of a select option, such as one model. */
export interface SelectChoice {
  readonly value: string
  readonly name: string
  readonly description?: string | null
}

/** A setting of a session the agent lets the client change, such as its model or thinking level. */
export interface ConfigOption {
  readonly id: string
  readonly name: string
  readonly category?: string | null
  readonly type: "select" | "boolean"
  readonly currentValue: string | boolean
  /** A select's choices, possibly in named groups. */
  readonly options?: readonly (SelectChoice | { readonly group: string; readonly options: readonly SelectChoice[] })[]
}

/** What `session/new` and `session/resume` answer. A resume answers no id, since the client named it. */
export interface SessionSetup {
  readonly sessionId?: string
  readonly configOptions?: readonly ConfigOption[] | null
  /** The agent's modes: the one the session runs, and those it offers, by id. */
  readonly modes?: { readonly currentModeId: string; readonly availableModes?: readonly { readonly id: string }[] | null } | null
}

/** Why a prompt's turn ended. */
export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled"

export type ToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other"
export type ToolStatus = "pending" | "in_progress" | "completed" | "failed"

/** What a tool call shows: a content block, a file's diff, or a terminal the client runs. */
export type ToolContent =
  | { readonly type: "content"; readonly content: ContentBlock }
  | { readonly type: "diff"; readonly path: string; readonly oldText?: string | null; readonly newText: string }
  | { readonly type: "terminal"; readonly terminalId: string }

/** A tool call as the agent reports it. An update carries only the fields that changed, and null leaves a field as it was. */
export interface ToolCall {
  readonly toolCallId: string
  readonly title?: string | null
  readonly kind?: ToolKind | null
  readonly status?: ToolStatus | null
  readonly content?: readonly ToolContent[] | null
  readonly locations?: readonly { readonly path: string }[] | null
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  /** What the agent adds of its own, outside the protocol. */
  readonly _meta?: Readonly<Record<string, unknown>> | null
}

/** A command the agent runs when a prompt names it after a `/`. */
export interface AvailableCommand {
  readonly name: string
  readonly description: string
  /** What the command takes after its name, as a hint. */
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

/** The agent asks the user before a tool call, with the options it offers. */
export interface PermissionRequest {
  readonly sessionId: string
  readonly toolCall: ToolCall
  readonly options: readonly PermissionOption[]
}

/** The client's answer to a permission request: one of its options, or cancelled when the turn stops. */
export interface PermissionResponse {
  readonly outcome: { readonly outcome: "cancelled" } | { readonly outcome: "selected"; readonly optionId: string }
}

/**
 * The agent asks the user to fill in a form, as MCP's elicitation does. Comet offers only form mode. The
 * schema is a flat object whose properties are the form's fields.
 */
export interface ElicitationRequest {
  readonly sessionId?: string
  /** The tool call that asks, when a call does. */
  readonly toolCallId?: string | null
  readonly mode: string
  readonly message: string
  readonly requestedSchema?: { readonly properties?: Readonly<Record<string, unknown>> | null; readonly required?: readonly string[] | null } | null
}

/** A value of a form's field: text, a number, a yes or no, or the choices of a field that takes several. */
export type ElicitationValue = string | number | boolean | readonly string[]

/** The client's answer to a form: its fields, or that the user declined it or dismissed it. */
export type ElicitationResponse = { readonly action: "accept"; readonly content: Readonly<Record<string, ElicitationValue>> } | { readonly action: "decline" | "cancel" }
