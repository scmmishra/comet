import { errorMessage } from "../../platform/errors"

export interface Tool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

export interface ToolResult {
  readonly text: string
  readonly isError?: boolean
}

export interface ToolSet {
  readonly tools: readonly Tool[]
  call(name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult>
}

export const SERVER_NAME = "comet"

export const TOOL_TIMEOUT_MS = 65 * 60_000

const PROTOCOL_VERSION = "2025-03-26"
const SERVER_INFO = { name: SERVER_NAME, version: "1" }
const INVALID_REQUEST = -32600
const METHOD_NOT_FOUND = -32601

type Request = { readonly id?: number | string; readonly method?: unknown; readonly params?: Record<string, unknown> }

export async function serveMcp(request: globalThis.Request, toolsFor: (authorization: string) => ToolSet | undefined): Promise<Response> {
  const tools = toolsFor(request.headers.get("authorization") ?? "")
  if (!tools) return new Response("Unauthorized", { status: 401 })
  if (request.method === "DELETE") return new Response(null, { status: 200 })
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST, DELETE" } })
  let raw: unknown
  try {
    raw = await request.json()
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: INVALID_REQUEST, message: "The request is not JSON." } }, 400)
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return json({ jsonrpc: "2.0", id: null, error: { code: INVALID_REQUEST, message: "The request must be a JSON object." } }, 400)
  }
  const message = raw as Request
  if (message.id === undefined) return new Response(null, { status: 202 })
  try {
    return json({ jsonrpc: "2.0", id: message.id, result: await answer(message, tools, request.signal) })
  } catch (error) {
    return json({ jsonrpc: "2.0", id: message.id, error: { code: METHOD_NOT_FOUND, message: errorMessage(error) } })
  }
}

async function answer(message: Request, tools: ToolSet, signal: AbortSignal): Promise<unknown> {
  switch (message.method) {
    case "initialize":
      return { protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO }
    case "ping":
      return {}
    case "tools/list":
      return { tools: tools.tools }
    case "tools/call": {
      const input = message.params?.arguments
      const result = await tools
        .call(String(message.params?.name), typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {}, signal)
        .catch((error): ToolResult => ({ text: errorMessage(error), isError: true }))
      return { content: [{ type: "text", text: result.text }], isError: !!result.isError }
    }
    default:
      throw new Error(`Comet's MCP server has no method ${String(message.method)}.`)
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
