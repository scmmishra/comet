import { errorMessage } from "../../platform/errors"

/**
 * A Model Context Protocol server over HTTP, as much of it as serving tools takes. Every agent Comet runs
 * connects to an MCP server at a URL, so this is how Comet offers them tools of its own. Each request is
 * one JSON-RPC message, answered with one JSON message. The server sends nothing unasked, so it opens no
 * event stream.
 */

/** A tool as MCP lists it. `inputSchema` is a JSON Schema object. */
export interface Tool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

/** What a tool call answers: text for the model, and whether the call failed. */
export interface ToolResult {
  readonly text: string
  readonly isError?: boolean
}

/** The tools one caller may use, and how each runs. `signal` aborts when the caller gives up on the call. */
export interface ToolSet {
  readonly tools: readonly Tool[]
  call(name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult>
}

/** The name agents know Comet's tools under, such as `mcp__comet__delegate` in Claude Code. */
export const SERVER_NAME = "comet"

/** How long an agent may wait for a call of Comet's tools. A handed-off task can run for an hour. */
export const TOOL_TIMEOUT_MS = 65 * 60_000

/** The protocol version Comet speaks when a client names none. Comet answers with the client's own when it names one. */
const PROTOCOL_VERSION = "2025-03-26"
const SERVER_INFO = { name: SERVER_NAME, version: "1" }
/** JSON-RPC's codes for a message that is no request, and for a method Comet does not have. */
const INVALID_REQUEST = -32600
const METHOD_NOT_FOUND = -32601

type Request = { readonly id?: number | string; readonly method?: unknown; readonly params?: Record<string, unknown> }

/**
 * Answers one HTTP request to the MCP endpoint. `toolsFor` names the caller's tools from its
 * Authorization header, or nothing for a caller Comet does not know, who is refused.
 */
export async function serveMcp(request: globalThis.Request, toolsFor: (authorization: string) => ToolSet | undefined): Promise<Response> {
  const tools = toolsFor(request.headers.get("authorization") ?? "")
  if (!tools) return new Response("Unauthorized", { status: 401 })
  // A client asks for an event stream with GET and ends its session with DELETE. Comet keeps neither.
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
  // A notification expects no answer.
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
      // A tool that fails answers the model with why, so the model can change course. It is not a protocol error.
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
