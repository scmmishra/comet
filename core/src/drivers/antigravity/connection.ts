import { JsonRpc, METHOD_NOT_FOUND, RpcError } from "../../platform/json-rpc"
import type { Process } from "../../platform/process"
import {
  PROTOCOL_VERSION,
  type ClientInfo,
  type ConfigOption,
  type ContentBlock,
  type ElicitationRequest,
  type ElicitationResponse,
  type InitializeResult,
  type McpServer,
  type PermissionRequest,
  type PermissionResponse,
  type SessionNotification,
  type SessionSetup,
  type StopReason,
} from "./protocol"

export const START_TIMEOUT_MS = 90_000

export interface AcpClient {
  readonly update: (notification: SessionNotification) => void
  readonly permission: (request: PermissionRequest) => Promise<PermissionResponse>
  readonly elicit?: (request: ElicitationRequest) => Promise<ElicitationResponse>
  readonly closed: (error: Error) => void
  readonly stray?: (line: string) => void
}

export interface ConnectOptions {
  readonly clientInfo: ClientInfo
  readonly authMethod?: string
}

export interface SessionParams {
  readonly cwd: string
  readonly mcpServers: readonly McpServer[]
  readonly _meta?: Readonly<Record<string, unknown>>
}

export class AcpConnection {
  private constructor(
    private readonly rpc: JsonRpc,
    readonly agent: InitializeResult,
  ) {}

  static async open(process: Process, client: AcpClient, options: ConnectOptions): Promise<AcpConnection> {
    if (client.stray) process.onStderrLine(client.stray)
    const rpc = new JsonRpc(
      process,
      {
        notification: (method, params) => method === "session/update" && client.update(params as SessionNotification),
        request: (method, params) => {
          if (method === "session/request_permission") return client.permission(params as PermissionRequest)
          if (method === "elicitation/create" && client.elicit) return client.elicit(params as ElicitationRequest)
          throw new RpcError(`Comet does not handle ${method}.`, METHOD_NOT_FOUND)
        },
        closed: client.closed,
      },
      { versioned: true, ...(client.stray ? { stray: client.stray } : {}) },
    )
    try {
      const agent = await answerInTime<InitializeResult | null>(rpc, "initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { compaction: {} }, ...(client.elicit ? { elicitation: { form: {} } } : {}) },
        clientInfo: options.clientInfo,
      })
      if (options.authMethod) await rpc.request("authenticate", { methodId: options.authMethod })
      return new AcpConnection(rpc, agent ?? {})
    } catch (error) {
      rpc.close()
      throw error
    }
  }

  newSession(params: SessionParams): Promise<SessionSetup> {
    return answerInTime(this.rpc, "session/new", params)
  }

  resumeSession(sessionId: string, params: SessionParams): Promise<SessionSetup> {
    return answerInTime(this.rpc, "session/resume", { sessionId, ...params })
  }

  loadSession(sessionId: string, params: SessionParams): Promise<SessionSetup> {
    return answerInTime(this.rpc, "session/load", { sessionId, ...params })
  }

  async prompt(sessionId: string, prompt: readonly ContentBlock[]): Promise<StopReason> {
    return (await this.rpc.request<{ stopReason: StopReason }>("session/prompt", { sessionId, prompt })).stopReason
  }

  cancel(sessionId: string) {
    this.rpc.notify("session/cancel", { sessionId })
  }

  async setMode(sessionId: string, modeId: string) {
    await this.rpc.request("session/set_mode", { sessionId, modeId })
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<readonly ConfigOption[] | undefined> {
    return (await this.rpc.request<{ configOptions?: ConfigOption[] } | null>("session/set_config_option", { sessionId, configId, value }))?.configOptions
  }

  close() {
    this.rpc.close()
  }
}

export class StartTimeout extends Error {
  constructor(method: string) {
    super(`The agent did not answer ${method} in ${START_TIMEOUT_MS / 1000} seconds, so Comet stopped it.`)
  }
}

// An agent that never answers would leave its turn starting for good.
async function answerInTime<T>(rpc: JsonRpc, method: string, params: unknown): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const silent = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Rejected first: closing fails the pending request, and its message would win the race.
      reject(new StartTimeout(method))
      rpc.close()
    }, START_TIMEOUT_MS)
  })
  try {
    return await Promise.race([rpc.request<T>(method, params), silent])
  } finally {
    clearTimeout(timer)
  }
}
