import { errorMessage } from "../../platform/errors"
import { JsonRpc, METHOD_NOT_FOUND, RpcError } from "../../platform/json-rpc"
import { explainEnd, run, type Process } from "../../platform/process"
import type { ToolResult } from "./server"
import { isHttpServer, type HttpServerConfig, type McpServerEntry, type StdioServerConfig } from "./config"

export const CONNECT_TIMEOUT_MS = 15_000
export const CALL_TIMEOUT_MS = 120_000
const MCP_PROTOCOL_VERSION = "2025-03-26"
const MAX_PAGES = 64
export const INITIALIZE_PARAMS = { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "comet", version: "1" } }

export interface UpstreamTool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

export interface UpstreamResource {
  readonly uri: string
  readonly name: string
  readonly description?: string
  readonly mimeType?: string
}

export interface UpstreamClient {
  readonly tools: readonly UpstreamTool[]
  readonly resources: readonly UpstreamResource[]
  callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult>
  readResource(uri: string, signal: AbortSignal): Promise<string>
  close(): void
}

export interface HttpAuth {
  token(): Promise<string | undefined>
  refresh(): Promise<string | undefined>
}

export interface ClientOptions {
  readonly signal?: AbortSignal
  readonly connectTimeoutMs?: number
  readonly callTimeoutMs?: number
  readonly launch?: (command: string[], options: { readonly cwd?: string; readonly env?: Record<string, string | undefined> }) => Process
  readonly fetch?: typeof fetch
  readonly onClosed?: (error: Error) => void
  readonly auth?: HttpAuth
}

export class McpAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "McpAuthError"
  }
}

type RpcCall = <T = unknown>(method: string, params?: unknown, signal?: AbortSignal, timeoutMs?: number) => Promise<T>

export function connectUpstream(entry: McpServerEntry, cwd: string, options: ClientOptions = {}): Promise<UpstreamClient> {
  return isHttpServer(entry) ? connectHttpMcp(entry, options) : connectStdioMcp(entry, cwd, options)
}

export async function connectStdioMcp(config: StdioServerConfig, cwd: string, options: ClientOptions = {}): Promise<UpstreamClient> {
  const command = [config.command, ...(config.args ?? [])]
  const spawnOptions = { cwd: config.cwd ?? cwd, ...(config.env ? { env: config.env } : {}) }
  const proc = options.launch ? options.launch(command, spawnOptions) : explainEnd(run(command, spawnOptions), config.command)
  const connectTimeout = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  const callTimeout = options.callTimeoutMs ?? CALL_TIMEOUT_MS

  let ready = false
  let closed = false
  const rpc = new JsonRpc(
    proc,
    {
      notification() {},
      request() {
        throw new RpcError("Comet's MCP client handles no server requests.", METHOD_NOT_FOUND)
      },
      closed(error) {
        closed = true
        if (ready) options.onClosed?.(error)
      },
    },
    { versioned: true },
  )

  const request: RpcCall = <T>(method: string, params?: unknown, signal?: AbortSignal, timeoutMs = callTimeout) => {
    if (closed) return Promise.reject(new Error("The MCP client is closed."))
    return withTimeout(rpc.request<T>(method, params), timeoutMs, signal, `MCP ${method}`)
  }

  try {
    const { tools, resources } = await handshake(request, (method, params) => rpc.notify(method, params), options.signal, connectTimeout, false)
    ready = true
    return {
      tools,
      resources,
      async callTool(name, args, signal) {
        const result = await request<RawCallResult>("tools/call", { name, arguments: args }, signal, callTimeout)
        return formatToolResult(result)
      },
      async readResource(uri, signal) {
        const result = await request<RawReadResourceResult>("resources/read", { uri }, signal, callTimeout)
        return formatResourceContents(result)
      },
      close() {
        if (closed) return
        closed = true
        rpc.close()
      },
    }
  } catch (error) {
    closed = true
    rpc.close()
    throw error
  }
}

export async function connectHttpMcp(config: HttpServerConfig, options: ClientOptions = {}): Promise<UpstreamClient> {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const connectTimeout = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  const callTimeout = options.callTimeoutMs ?? CALL_TIMEOUT_MS
  const lifecycle = new AbortController()
  let nextId = 1
  let sessionId: string | undefined
  let closed = false
  const staticAuthorization = Object.keys(config.headers ?? {}).some((name) => name.toLowerCase() === "authorization")
  const auth = staticAuthorization ? undefined : options.auth
  let token: string | undefined
  const bearer = (): Record<string, string> => (token ? { authorization: `Bearer ${token}` } : {})

  const post = async <T>(method: string, params: unknown, id: number | undefined, signal: AbortSignal | undefined, timeoutMs: number): Promise<T> => {
    if (closed) throw new Error("The MCP client is closed.")
    const combined = combineSignals(lifecycle.signal, signal, timeoutMs, `MCP ${method}`)
    try {
      const body = JSON.stringify({ jsonrpc: "2.0", ...(id !== undefined ? { id } : {}), method, ...(params !== undefined ? { params } : {}) })
      const send = () => {
        const headers: Record<string, string> = {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
          ...bearer(),
          ...config.headers,
        }
        return fetchImpl(config.url, { method: "POST", headers, body, signal: combined.signal })
      }
      if (auth) token = await auth.token()
      let response = await send()
      if (response.status === 401 && auth) {
        await response.body?.cancel().catch(() => undefined)
        token = await auth.refresh()
        if (token) response = await send()
      }
      const receivedSessionId = response.headers.get("mcp-session-id")
      if (receivedSessionId) sessionId = receivedSessionId

      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined)
        throw new McpAuthError(`MCP server requires authentication (${response.status}).`)
      }

      if (id === undefined) {
        await response.body?.cancel().catch(() => undefined)
        if (response.ok || response.status === 202 || response.status === 204 || response.status === 405) return undefined as T
        throw new Error(`MCP notification ${method} failed with HTTP ${response.status}.`)
      }

      if (!response.ok) {
        const text = await response.text().catch(() => "")
        throw new Error(`MCP HTTP ${response.status}${text.trim() ? `: ${text.trim()}` : ""}`)
      }

      const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
      const parsed = contentType.includes("text/event-stream") ? await readSseResponse(response, id) : ((await response.json()) as JsonRpcResponse)
      if (parsed.error) throw new RpcError(parsed.error.message ?? "MCP request failed.", parsed.error.code)
      return parsed.result as T
    } finally {
      combined.cleanup()
    }
  }

  const request: RpcCall = (method, params, signal, timeoutMs = callTimeout) => post(method, params, nextId++, signal, timeoutMs)
  const notify = async (method: string, params?: unknown) => {
    await post<void>(method, params, undefined, options.signal, connectTimeout)
  }

  try {
    const { tools, resources } = await handshake(request, notify, options.signal, connectTimeout, true)
    return {
      tools,
      resources,
      async callTool(name, args, signal) {
        const result = await request<RawCallResult>("tools/call", { name, arguments: args }, signal, callTimeout)
        return formatToolResult(result)
      },
      async readResource(uri, signal) {
        const result = await request<RawReadResourceResult>("resources/read", { uri }, signal, callTimeout)
        return formatResourceContents(result)
      },
      close() {
        if (closed) return
        closed = true
        lifecycle.abort()
        if (sessionId) {
          void Promise.resolve(fetchImpl(config.url, { method: "DELETE", headers: { "mcp-session-id": sessionId, ...bearer(), ...config.headers } })).catch(() => undefined)
        }
      },
    }
  } catch (error) {
    closed = true
    lifecycle.abort()
    throw error
  }
}

async function handshake(
  request: RpcCall,
  notify: (method: string, params?: unknown) => Promise<void> | void,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  parallel: boolean,
) {
  await request("initialize", INITIALIZE_PARAMS, signal, timeoutMs)
  await notify("notifications/initialized")
  if (parallel) {
    const [tools, resources] = await Promise.all([
      listPaginated<RawTool, UpstreamTool>(request, "tools/list", "tools", toTool, signal, timeoutMs),
      listResourcesBestEffort(request, signal, timeoutMs),
    ])
    return { tools, resources }
  }
  const tools = await listPaginated<RawTool, UpstreamTool>(request, "tools/list", "tools", toTool, signal, timeoutMs)
  const resources = await listResourcesBestEffort(request, signal, timeoutMs)
  return { tools, resources }
}

async function listResourcesBestEffort(request: RpcCall, signal: AbortSignal | undefined, timeoutMs: number): Promise<UpstreamResource[]> {
  try {
    return await listPaginated<RawResource, UpstreamResource>(request, "resources/list", "resources", toResource, signal, timeoutMs)
  } catch (error) {
    if (error instanceof McpAuthError || signal?.aborted) throw error
    if (error instanceof RpcError || /HTTP 40[45]/.test(errorMessage(error))) return []
    throw error
  }
}

async function listPaginated<Raw, Out>(
  request: RpcCall,
  method: string,
  field: string,
  map: (raw: Raw) => Out | undefined,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<Out[]> {
  const items: Out[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const response = await request<Record<string, unknown>>(method, cursor ? { cursor } : undefined, signal, timeoutMs)
    const rawList = Array.isArray(response?.[field]) ? (response[field] as Raw[]) : []
    for (const raw of rawList) {
      const mapped = map(raw)
      if (mapped) items.push(mapped)
    }
    const next = typeof response?.nextCursor === "string" && response.nextCursor ? response.nextCursor : undefined
    if (!next || next === cursor) break
    cursor = next
  }
  return items
}

interface JsonRpcResponse {
  readonly id?: number | string | null
  readonly result?: unknown
  readonly error?: { readonly code?: number; readonly message?: string }
}

async function readSseResponse(response: Response, expectedId: number): Promise<JsonRpcResponse> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error("MCP event stream had no response body.")
  const decoder = new TextDecoder()
  let buffer = ""
  const takeBlock = (block: string): JsonRpcResponse | undefined => {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
    if (!dataLines.length) return undefined
    const payload = dataLines.join("\n").trim()
    if (!payload || payload === "[DONE]") return undefined
    try {
      const parsed = JSON.parse(payload) as JsonRpcResponse
      return parsed && typeof parsed === "object" && parsed.id === expectedId ? parsed : undefined
    } catch {
      return undefined
    }
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (value) buffer += decoder.decode(value, { stream: true })
      const blocks = buffer.split(/\r?\n\r?\n/)
      buffer = done ? "" : blocks.pop() ?? ""
      for (const block of blocks) {
        const matched = takeBlock(block)
        if (matched) return matched
      }
      if (done) break
    }
    if (buffer.trim()) {
      const matched = takeBlock(buffer)
      if (matched) return matched
    }
    throw new Error("MCP event stream ended without a response.")
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

interface RawTool {
  readonly name?: unknown
  readonly description?: unknown
  readonly inputSchema?: unknown
}

function toTool(raw: RawTool): UpstreamTool | undefined {
  if (!raw || typeof raw.name !== "string" || !raw.name) return undefined
  const description = typeof raw.description === "string" ? raw.description : ""
  const inputSchema =
    raw.inputSchema && typeof raw.inputSchema === "object" && !Array.isArray(raw.inputSchema)
      ? (raw.inputSchema as Record<string, unknown>)
      : { type: "object", properties: {} }
  return { name: raw.name, description, inputSchema }
}

interface RawResource {
  readonly uri?: unknown
  readonly name?: unknown
  readonly description?: unknown
  readonly mimeType?: unknown
}

function toResource(raw: RawResource): UpstreamResource | undefined {
  if (!raw || typeof raw.uri !== "string" || !raw.uri) return undefined
  return {
    uri: raw.uri,
    name: typeof raw.name === "string" && raw.name ? raw.name : raw.uri,
    ...(typeof raw.description === "string" && raw.description ? { description: raw.description } : {}),
    ...(typeof raw.mimeType === "string" && raw.mimeType ? { mimeType: raw.mimeType } : {}),
  }
}

interface RawCallResult {
  readonly content?: readonly unknown[]
  readonly isError?: boolean
  readonly structuredContent?: unknown
}

function formatToolResult(result: RawCallResult | undefined): ToolResult {
  const parts: string[] = []
  for (const item of result?.content ?? []) {
    if (!item || typeof item !== "object") continue
    const block = item as Record<string, unknown>
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text)
    } else if (block.type === "image") {
      parts.push(`[image: ${typeof block.mimeType === "string" ? block.mimeType : "unknown"}]`)
    } else if (block.type === "audio") {
      parts.push(`[audio: ${typeof block.mimeType === "string" ? block.mimeType : "unknown"}]`)
    } else if (block.type === "resource" && block.resource && typeof block.resource === "object") {
      const res = block.resource as Record<string, unknown>
      const uri = typeof res.uri === "string" ? res.uri : "resource"
      if (typeof res.text === "string") parts.push(`[resource ${uri}]\n${res.text}`)
      else parts.push(`[binary resource ${uri}]`)
    } else if (block.type === "resource_link" && typeof block.uri === "string") {
      const label = typeof block.name === "string" && block.name ? block.name : block.uri
      parts.push(`[resource_link ${label}: ${block.uri}]`)
    } else {
      parts.push(JSON.stringify(block))
    }
  }
  const text = parts.length ? parts.join("\n\n") : result?.structuredContent !== undefined ? JSON.stringify(result.structuredContent, null, 2) : ""
  return { text, ...(result?.isError ? { isError: true } : {}) }
}

interface RawReadResourceResult {
  readonly contents?: readonly Record<string, unknown>[]
}

function formatResourceContents(result: RawReadResourceResult | undefined): string {
  const contents = result?.contents ?? []
  if (!contents.length) return "(empty resource)"
  return contents
    .map((entry) => {
      if (typeof entry.text === "string") return entry.text
      const uri = typeof entry.uri === "string" ? entry.uri : "resource"
      const mime = typeof entry.mimeType === "string" ? entry.mimeType : "application/octet-stream"
      const size = typeof entry.blob === "string" ? entry.blob.length : 0
      return `[binary resource ${uri} (${mime}, ${size} base64 chars)]`
    })
    .join("\n\n")
}

function withTimeout<T>(promise: Promise<T>, ms: number, signal: AbortSignal | undefined, label: string): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortError(signal, label))
  // Attach a catch handler so a rejected late promise after timeout/abort never leaks unhandled rejections.
  promise.catch(() => undefined)
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`${label} timed out after ${ms} ms.`))
    }, ms)
    const onAbort = () => {
      cleanup()
      reject(abortError(signal, label))
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  })
}

function combineSignals(a: AbortSignal, b: AbortSignal | undefined, timeoutMs: number, label: string) {
  const controller = new AbortController()
  const onA = () => controller.abort(a.reason ?? new Error(`${label} was closed.`))
  const onB = () => controller.abort(b?.reason ?? new Error(`${label} was cancelled.`))
  if (a.aborted) onA()
  else a.addEventListener("abort", onA, { once: true })
  if (b?.aborted) onB()
  else b?.addEventListener("abort", onB, { once: true })
  const timer = setTimeout(() => controller.abort(new Error(`${label} timed out after ${timeoutMs} ms.`)), timeoutMs)
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      a.removeEventListener("abort", onA)
      b?.removeEventListener("abort", onB)
    },
  }
}

const abortError = (signal: AbortSignal | undefined, label: string) =>
  signal?.reason instanceof Error ? signal.reason : new Error(`${label} was cancelled.`)
