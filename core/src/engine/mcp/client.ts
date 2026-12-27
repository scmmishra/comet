import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { Protocol } from "@modelcontextprotocol/sdk/shared/protocol.js"
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import { ErrorCode, McpError, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import { parseJson } from "../../platform/data-files"
import { errorMessage } from "../../platform/errors"
import { explainEnd, run, type Process } from "../../platform/process"
import { isRecord } from "../../platform/text"
import { isHttpServer, type HttpServerConfig, type McpServerEntry, type StdioServerConfig } from "./config"
import type { ToolResult } from "./server"

export const CONNECT_TIMEOUT_MS = 15_000, CALL_TIMEOUT_MS = 120_000
export const INITIALIZE_PARAMS = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "comet", version: "1" } }
const LooseResult = z.looseObject({})

export type UpstreamTool = { readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown> }
export type UpstreamResource = { readonly uri: string; readonly name: string; readonly description?: string; readonly mimeType?: string }
export type UpstreamClient = { readonly tools: readonly UpstreamTool[]; readonly resources: readonly UpstreamResource[]; callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult>; readResource(uri: string, signal: AbortSignal): Promise<string>; close(): void }
export type HttpAuth = { token(): Promise<string | undefined>; refresh(): Promise<string | undefined> }
export type ClientOptions = { readonly signal?: AbortSignal; readonly connectTimeoutMs?: number; readonly callTimeoutMs?: number; readonly launch?: (command: string[], options: { readonly cwd?: string; readonly env?: Record<string, string | undefined> }) => Process; readonly fetch?: typeof fetch; readonly onClosed?: (error: Error) => void; readonly auth?: HttpAuth }
export class McpAuthError extends Error {
  constructor(message: string) { super(message); this.name = "McpAuthError" }
}
export const isSessionExpiredError = (error: unknown): boolean => error instanceof StreamableHTTPError && error.code === 404

export const connectUpstream = (entry: McpServerEntry, cwd: string, options: ClientOptions = {}) =>
  isHttpServer(entry) ? connectHttpMcp(entry, options) : connectStdioMcp(entry, cwd, options)

export function connectStdioMcp(config: StdioServerConfig, cwd: string, options: ClientOptions = {}): Promise<UpstreamClient> {
  const command = [config.command, ...(config.args ?? [])], spawnOptions = { cwd: config.cwd ?? cwd, ...(config.env ? { env: config.env } : {}) }
  const proc = options.launch ? options.launch(command, spawnOptions) : explainEnd(run(command, spawnOptions), config.command)
  let closed = false, failure: Error | undefined
  const transport: Transport = {
    start: async () => void (async () => {
      try { for await (const line of proc.lines) { const msg = parseJson<JSONRPCMessage>(line); if (msg) transport.onmessage?.(msg) } }
      catch (error) { failure = error instanceof Error ? error : new Error(errorMessage(error)) }
      finally { if (!closed) { closed = true; transport.onclose?.() } }
    })(),
    send: async (message) => proc.write(JSON.stringify(message)),
    close: async () => { if (!closed) { closed = true; proc.close(); transport.onclose?.() } },
  }
  return connectTransport(transport, options, false, { closeError: () => failure })
}

export function connectHttpMcp(config: HttpServerConfig, options: ClientOptions = {}): Promise<UpstreamClient> {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const auth = Object.keys(config.headers ?? {}).some((k) => k.toLowerCase() === "authorization") ? undefined : options.auth
  let token: string | undefined
  const wrappedFetch: FetchLike = async (url, init) => {
    const method = (init?.method ?? "GET").toUpperCase()
    // Comet uses Streamable HTTP for POST requests and DELETE teardown only, not unsolicited GET streams.
    if (method === "GET") return new Response(null, { status: 405 })
    const send = (extra?: RequestInit) => { const headers = new Headers(init?.headers); if (token) headers.set("authorization", `Bearer ${token}`); return fetchImpl(url, { ...init, headers, ...extra }) }
    if (method === "DELETE") return send({ signal: undefined })
    if (auth) token = await auth.token()
    let res = await send()
    if (res.status === 401 && auth) {
      await res.body?.cancel().catch(() => undefined)
      token = await auth.refresh()
      if (token) res = await send()
    }
    if (res.status === 401 || res.status === 403) { await res.body?.cancel().catch(() => undefined); throw new McpAuthError(`MCP server requires authentication (${res.status}).`) }
    return res
  }
  const transport = new StreamableHTTPClientTransport(new URL(config.url), { fetch: wrappedFetch, ...(config.headers ? { requestInit: { headers: config.headers } } : {}) })
  return connectTransport(transport, options, true, { terminate: () => void transport.terminateSession().catch(() => undefined) })
}

type RpcReq = (method: string, params: Record<string, unknown> | undefined, signal: AbortSignal | undefined, timeout: number) => Promise<Record<string, unknown>>

async function connectTransport(transport: Transport, options: ClientOptions, parallel: boolean, hooks: { readonly closeError?: () => Error | undefined; readonly terminate?: () => void }): Promise<UpstreamClient> {
  const connectTimeout = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS, callTimeout = options.callTimeoutMs ?? CALL_TIMEOUT_MS
  const client = new Client(INITIALIZE_PARAMS.clientInfo, { enforceStrictCapabilities: false })
  let ready = false, closed: unknown
  const req: RpcReq = (method, params, signal, timeout) =>
    closed ? Promise.reject(closed) : client.request({ method, ...(params ? { params } : {}) }, LooseResult, { signal, timeout })
  const closeError = () => hooks.closeError?.() ?? new Error("The MCP server closed the connection.")
  client.onclose = () => { if (closed) return; const error = (closed = closeError()); if (ready) options.onClosed?.(error) }
  try {
    // Attach without Client.connect's strict InitializeResultSchema so minimal servers still handshake.
    await Protocol.prototype.connect.call(client, transport)
    const init = await req("initialize", INITIALIZE_PARAMS, options.signal, connectTimeout)
    if (typeof init.protocolVersion === "string") transport.setProtocolVersion?.(init.protocolVersion)
    await client.notification({ method: "notifications/initialized" })
    const listTools = () => listPaginated(req, "tools/list", "tools", toTool, options.signal, connectTimeout)
    const listResources = () =>
      listPaginated(req, "resources/list", "resources", toResource, options.signal, connectTimeout).catch((error) => {
        if (error instanceof McpAuthError || options.signal?.aborted) throw error
        if ((error instanceof McpError && error.code !== ErrorCode.RequestTimeout && error.code !== ErrorCode.ConnectionClosed) || (error instanceof StreamableHTTPError && (error.code === 404 || error.code === 405))) return []
        throw error
      })
    const [tools, resources] = parallel ? await Promise.all([listTools(), listResources()]) : [await listTools(), await listResources()]
    if (closed) throw closed
    ready = true
    const runCall = async <T>(work: () => Promise<T>): Promise<T> => {
      try {
        return await work()
      } catch (error) {
        if (ready && !closed && (isSessionExpiredError(error) || error instanceof McpAuthError || (error instanceof McpError && error.code === ErrorCode.ConnectionClosed))) {
          closed = error
          void client.close().catch(() => undefined)
          options.onClosed?.(error instanceof Error ? error : new Error(errorMessage(error)))
        }
        throw error
      }
    }
    return {
      tools, resources,
      callTool: async (name, args, signal) => formatToolResult(await runCall(() => req("tools/call", { name, arguments: args }, signal, callTimeout))),
      readResource: async (uri, signal) => formatResourceContents(await runCall(() => req("resources/read", { uri }, signal, callTimeout))),
      close: () => { if (!closed) { closed = new Error("The MCP client is closed."); hooks.terminate?.(); void client.close().catch(() => undefined) } },
    }
  } catch (error) {
    closed = hooks.closeError?.() ?? error
    void client.close().catch(() => undefined)
    throw closed
  }
}

async function listPaginated<T>(req: RpcReq, method: string, field: string, map: (raw: Record<string, unknown>) => T | undefined, signal: AbortSignal | undefined, timeout: number): Promise<T[]> {
  const items: T[] = []
  let cursor: string | undefined
  for (let page = 0; page < 64; page++) {
    const res = await req(method, cursor ? { cursor } : undefined, signal, timeout)
    for (const raw of Array.isArray(res[field]) ? res[field] : []) { const m = isRecord(raw) ? map(raw) : undefined; if (m) items.push(m) }
    const next = str(res.nextCursor)
    if (!next || next === cursor) break
    cursor = next
  }
  return items
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined)
const toTool = (r: Record<string, unknown>): UpstreamTool | undefined =>
  str(r.name) ? { name: str(r.name)!, description: typeof r.description === "string" ? r.description : "", inputSchema: isRecord(r.inputSchema) ? r.inputSchema : { type: "object", properties: {} } } : undefined
const toResource = (r: Record<string, unknown>): UpstreamResource | undefined =>
  str(r.uri) ? { uri: str(r.uri)!, name: str(r.name) ?? str(r.uri)!, ...(str(r.description) ? { description: str(r.description) } : {}), ...(str(r.mimeType) ? { mimeType: str(r.mimeType) } : {}) } : undefined

function formatToolResult(result: Record<string, unknown>): ToolResult {
  const parts = (Array.isArray(result.content) ? result.content : []).filter(isRecord).map((item) => {
    if (item.type === "text" && typeof item.text === "string") return item.text
    if (item.type === "image" || item.type === "audio") return `[${item.type}: ${str(item.mimeType) ?? "unknown"}]`
    if (item.type === "resource" && isRecord(item.resource)) return typeof item.resource.text === "string" ? `[resource ${str(item.resource.uri) ?? "resource"}]\n${item.resource.text}` : `[binary resource ${str(item.resource.uri) ?? "resource"}]`
    if (item.type === "resource_link" && str(item.uri)) return `[resource_link ${str(item.name) ?? item.uri}: ${item.uri}]`
    return JSON.stringify(item)
  })
  const text = parts.length ? parts.join("\n\n") : result.structuredContent !== undefined ? JSON.stringify(result.structuredContent, null, 2) : ""
  return { text, ...(result.isError ? { isError: true } : {}) }
}

const formatResourceContents = (result: Record<string, unknown>) => {
  const contents = Array.isArray(result.contents) ? result.contents.filter(isRecord) : []
  return contents.length ? contents.map((e) => (typeof e.text === "string" ? e.text : `[binary resource ${str(e.uri) ?? "resource"} (${str(e.mimeType) ?? "application/octet-stream"}, ${typeof e.blob === "string" ? e.blob.length : 0} base64 chars)]`)).join("\n\n") : "(empty resource)"
}
