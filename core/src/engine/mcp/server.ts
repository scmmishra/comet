import { errorMessage } from "../../platform/errors"
import { isRecord } from "../../platform/text"
import type { CallMeta } from "../driver"

export interface Tool {
  readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown>
  /** Claude Code hides MCP tools until the agent searches for them. This one is always in view. */
  readonly alwaysLoad?: boolean
}
export interface ToolResult { readonly text: string; readonly isError?: boolean }
export interface ToolSet { readonly tools: readonly Tool[]; call(name: string, input: Record<string, unknown>, signal: AbortSignal, meta?: CallMeta): Promise<ToolResult> }

export const SERVER_NAME = "comet"
export const TOOL_TIMEOUT_MS = 65 * 60_000
const PROTOCOL_VERSION = "2025-03-26"
const SERVER_INFO = { name: SERVER_NAME, version: "1" }
const ALWAYS_LOAD = { "anthropic/alwaysLoad": true }

type RpcRequest = { readonly id?: number | string; readonly method?: unknown; readonly params?: Record<string, unknown> }

export async function serveMcp(request: globalThis.Request, toolsFor: (authorization: string) => ToolSet | undefined): Promise<Response> {
  const tools = toolsFor(request.headers.get("authorization") ?? "")
  if (!tools) return new Response("Unauthorized", { status: 401 })
  if (request.method === "DELETE") return new Response(null, { status: 200 })
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST, DELETE" } })
  let raw: unknown
  try { raw = await request.json() } catch { return rpcError(null, -32600, "The request is not JSON.", 400) }
  if (!isRecord(raw)) return rpcError(null, -32600, "The request must be a JSON object.", 400)
  const message = raw as RpcRequest
  if (message.id === undefined) return new Response(null, { status: 202 })
  try { return json({ jsonrpc: "2.0", id: message.id, result: await answer(message, tools, request.signal) }) }
  catch (error) { return rpcError(message.id, -32601, errorMessage(error)) }
}

async function answer(message: RpcRequest, tools: ToolSet, signal: AbortSignal): Promise<unknown> {
  switch (message.method) {
    case "initialize":
      return { protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO }
    case "ping": return {}
    case "tools/list": return { tools: tools.tools.map(({ name, description, inputSchema, alwaysLoad }) => ({ name, description, inputSchema, ...(alwaysLoad ? { _meta: ALWAYS_LOAD } : {}) })) }
    case "tools/call": {
      const input = message.params?.arguments, meta = message.params?._meta
      const result = await tools.call(String(message.params?.name), isRecord(input) ? input : {}, signal, isRecord(meta) ? meta : undefined).catch((error): ToolResult => ({ text: errorMessage(error), isError: true }))
      return { content: [{ type: "text", text: result.text }], isError: !!result.isError }
    }
    default: throw new Error(`Comet's MCP server has no method ${String(message.method)}.`)
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const rpcError = (id: number | string | null, code: number, message: string, status = 200) => json({ jsonrpc: "2.0", id, error: { code, message } }, status)
