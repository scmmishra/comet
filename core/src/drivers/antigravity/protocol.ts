export const PROTOCOL_VERSION = 1
export type {
  AvailableCommand, ContentBlock, PermissionOption, PermissionOptionKind, StopReason, ToolKind,
  Implementation as ClientInfo, RequestPermissionRequest as PermissionRequest, RequestPermissionResponse as PermissionResponse,
  SessionConfigSelectOption as SelectChoice, ToolCallContent as ToolContent, ToolCallStatus as ToolStatus, ToolCallUpdate as ToolCall,
} from "@agentclientprotocol/sdk"
import type { AvailableCommand, CompactionSummaryChunk, CompactionUpdate, ContentBlock, CurrentModeUpdate, Implementation, InitializeResponse, McpServerHttp, RequestPermissionRequest, RequestPermissionResponse, SessionConfigSelectOption, StopReason, ToolCallUpdate, UsageUpdate } from "@agentclientprotocol/sdk"
import { withTimeout } from "../../platform/abort"
import { JsonRpc, METHOD_NOT_FOUND, RpcError } from "../../platform/json-rpc"
import type { Process } from "../../platform/process"

export const AUTH_REQUIRED = -32000, START_TIMEOUT_MS = 90_000
export type InitializeResult = Partial<InitializeResponse>
export type McpServer = McpServerHttp & { readonly type: "http" }
export interface ConfigOption {
  readonly id: string; readonly name: string; readonly category?: string | null; readonly type: "select" | "boolean"; readonly currentValue: string | boolean
  readonly options?: readonly (SessionConfigSelectOption | { readonly group: string; readonly options: readonly SessionConfigSelectOption[] })[]
}
export interface SessionSetup {
  readonly sessionId?: string; readonly configOptions?: readonly ConfigOption[] | null
  readonly modes?: { readonly currentModeId: string; readonly availableModes?: readonly { readonly id: string }[] | null } | null
}
export type SessionUpdate =
  | { readonly sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk"; readonly content: ContentBlock }
  | ({ readonly sessionUpdate: "tool_call" | "tool_call_update" } & ToolCallUpdate)
  | ({ readonly sessionUpdate: "compaction_update" } & CompactionUpdate)
  | ({ readonly sessionUpdate: "compaction_summary_chunk" } & CompactionSummaryChunk)
  | ({ readonly sessionUpdate: "usage_update" } & UsageUpdate)
  | { readonly sessionUpdate: "config_option_update"; readonly configOptions: readonly ConfigOption[] }
  | ({ readonly sessionUpdate: "current_mode_update" } & CurrentModeUpdate)
  | { readonly sessionUpdate: "available_commands_update"; readonly availableCommands: readonly AvailableCommand[] }
  | { readonly sessionUpdate: "plan" | "session_info_update" }
export interface SessionNotification { readonly sessionId: string; readonly update: SessionUpdate }
export type ElicitationValue = string | number | boolean | readonly string[]
export interface ElicitationRequest { readonly sessionId?: string; readonly toolCallId?: string | null; readonly mode: string; readonly message: string; readonly requestedSchema?: { readonly properties?: Readonly<Record<string, unknown>> | null; readonly required?: readonly string[] | null } | null }
export type ElicitationResponse = { readonly action: "accept"; readonly content: Readonly<Record<string, ElicitationValue>> } | { readonly action: "decline" | "cancel" }
export interface ConnectOptions { readonly clientInfo: Implementation; readonly authMethod?: string; readonly authTimeoutMs?: number | null }
export interface SessionParams { readonly cwd: string; readonly mcpServers: readonly McpServer[]; readonly _meta?: Readonly<Record<string, unknown>> }
export interface AcpClient {
  readonly update: (notification: SessionNotification) => void; readonly permission: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>
  readonly elicit?: (request: ElicitationRequest) => Promise<ElicitationResponse>; readonly closed: (error: Error) => void; readonly stray?: (line: string) => void
}
export class StartTimeout extends Error {
  constructor(method: string, timeoutMs = START_TIMEOUT_MS) { super(`The agent did not answer ${method} in ${timeoutMs / 1000} seconds, so Comet stopped it.`) }
}

// An agent that never answers would leave its turn starting for good. Closing happens after StartTimeout wins the race.
const answerInTime = <T>(rpc: JsonRpc, method: string, params: unknown, timeoutMs = START_TIMEOUT_MS): Promise<T> =>
  withTimeout(rpc.request<T>(method, params), timeoutMs, () => new StartTimeout(method, timeoutMs)).catch((err) => { if (err instanceof StartTimeout) rpc.close(); throw err })

export class AcpConnection {
  private constructor(private readonly rpc: JsonRpc, readonly agent: InitializeResult) {}

  static async open(process: Process, client: AcpClient, options: ConnectOptions): Promise<AcpConnection> {
    if (client.stray) process.onStderrLine(client.stray)
    const rpc = new JsonRpc(process, {
      notification: (method, params) => method === "session/update" && client.update(params as SessionNotification),
      request: (method, params) => {
        if (method === "session/request_permission") return client.permission(params as RequestPermissionRequest)
        if (method === "elicitation/create" && client.elicit) return client.elicit(params as ElicitationRequest)
        throw new RpcError(`Comet does not handle ${method}.`, METHOD_NOT_FOUND)
      },
      closed: client.closed,
    }, { versioned: true, ...(client.stray ? { stray: client.stray } : {}) })
    try {
      const agent = await answerInTime<InitializeResult | null>(rpc, "initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { compaction: {} }, ...(client.elicit ? { elicitation: { form: {} } } : {}) },
        clientInfo: options.clientInfo,
      })
      if (options.authMethod) {
        await (options.authTimeoutMs === null
          ? rpc.request("authenticate", { methodId: options.authMethod })
          : answerInTime(rpc, "authenticate", { methodId: options.authMethod }, options.authTimeoutMs ?? START_TIMEOUT_MS))
      }
      return new AcpConnection(rpc, agent ?? {})
    } catch (error) { rpc.close(); throw error }
  }

  newSession = (params: SessionParams): Promise<SessionSetup> => answerInTime(this.rpc, "session/new", params)
  resumeSession = (sessionId: string, params: SessionParams): Promise<SessionSetup> => answerInTime(this.rpc, "session/resume", { sessionId, ...params })
  loadSession = (sessionId: string, params: SessionParams): Promise<SessionSetup> => answerInTime(this.rpc, "session/load", { sessionId, ...params })
  prompt = async (sessionId: string, prompt: readonly ContentBlock[]): Promise<StopReason> => (await this.rpc.request<{ stopReason: StopReason }>("session/prompt", { sessionId, prompt })).stopReason
  cancel = (sessionId: string) => this.rpc.notify("session/cancel", { sessionId })
  setMode = async (sessionId: string, modeId: string) => { await answerInTime(this.rpc, "session/set_mode", { sessionId, modeId }) }
  setConfigOption = async (sessionId: string, configId: string, value: string): Promise<readonly ConfigOption[] | undefined> =>
    (await answerInTime<{ configOptions?: ConfigOption[] } | null>(this.rpc, "session/set_config_option", { sessionId, configId, value }))?.configOptions
  close = () => this.rpc.close()
}
