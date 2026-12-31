import { expect, test } from "bun:test"
import { serveMcp, type ToolSet } from "./server"

const tools: ToolSet = {
  tools: [{ name: "echo", description: "Says it back.", inputSchema: { type: "object", properties: { text: { type: "string" } } } }],
  call: async (name, input) => {
    if (name !== "echo") throw new Error(`No tool called ${name}.`)
    return { text: String(input.text) }
  },
}
const known = (authorization: string) => (authorization === "Bearer good" ? tools : undefined)

const post = (body: unknown, authorization = "Bearer good") => serveMcp(new Request("http://127.0.0.1/mcp", { method: "POST", headers: { authorization }, body: typeof body === "string" ? body : JSON.stringify(body) }), known)
const result = async (body: unknown) => (await (await post(body)).json()) as { result?: Record<string, unknown>; error?: { code?: number; message: string } }

test("refuses a caller it does not know", async () => {
  expect((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "Bearer bad")).status).toBe(401)
})

test("starts a session on the version the client speaks, and lists the caller's tools", async () => {
  expect((await result({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "comet" } })
  expect((await result({ jsonrpc: "2.0", id: 1, method: "initialize" })).result).toMatchObject({ protocolVersion: "2025-03-26" })
  expect((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202)
  expect((await result({ jsonrpc: "2.0", id: 2, method: "tools/list" })).result).toEqual({ tools: tools.tools })
})

test("lists a tool that must always be loaded with Claude Code's mark, and none of a tool's own fields", async () => {
  const { name, description, inputSchema } = tools.tools[0]!, own = { name, description, inputSchema, autoApproved: true, summary: () => "" }
  const listing: ToolSet = { ...tools, tools: [own, { ...own, name: "wait", alwaysLoad: true }] }
  const response = await serveMcp(new Request("http://127.0.0.1/mcp", { method: "POST", headers: { authorization: "Bearer good" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }), () => listing)
  expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { tools: [{ name, description, inputSchema }, { name: "wait", description, inputSchema, _meta: { "anthropic/alwaysLoad": true } }] } })
})

test("runs a tool and answers with its text", async () => {
  expect((await result({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { text: "hello" } } })).result).toEqual({ content: [{ type: "text", text: "hello" }], isError: false })
})

test("runs a tool with no input when the call's arguments are no object", async () => {
  const given: unknown[] = []
  const recording: ToolSet = { tools: tools.tools, call: async (_name, input) => (given.push(input), { text: "ok" }) }
  const call = (args: unknown) => serveMcp(new Request("http://127.0.0.1/mcp", { method: "POST", headers: { authorization: "Bearer good" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: args } }) }), () => recording)
  await call("hello")
  await call(null)
  expect(given).toEqual([{}, {}])
})

test("gives a tool what the call says beside its input, and nothing when that is no object", async () => {
  const given: unknown[] = []
  const recording: ToolSet = { tools: tools.tools, call: async (_name, _input, _signal, meta) => (given.push(meta), { text: "ok" }) }
  for (const params of [{ _meta: { "agent/callId": "c1" } }, { _meta: "c1" }, {}]) await serveMcp(new Request("http://127.0.0.1/mcp", { method: "POST", headers: { authorization: "Bearer good" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", ...params } }) }), () => recording)
  expect(given).toEqual([{ "agent/callId": "c1" }, undefined, undefined])
})

test("a tool that fails tells the model why, and an unknown method is a protocol error", async () => {
  expect((await result({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "missing" } })).result).toEqual({ content: [{ type: "text", text: "No tool called missing." }], isError: true })
  expect((await result({ jsonrpc: "2.0", id: 4, method: "tools/call" })).result).toEqual({ content: [{ type: "text", text: "No tool called undefined." }], isError: true })
  expect((await result({ jsonrpc: "2.0", id: 5, method: "resources/list" })).error?.message).toBe("Comet's MCP server has no method resources/list.")
  const invalidJson = await post("not json")
  expect(invalidJson.status).toBe(400)
  expect(await invalidJson.json()).toEqual({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "The request is not JSON." },
  })
  for (const nonObject of [null, [], 123, '"str"']) {
    const response = await post(nonObject)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "The request must be a JSON object." },
    })
  }
})

test("keeps no event stream and lets a client end its session", async () => {
  const ask = (method: string) => serveMcp(new Request("http://127.0.0.1/mcp", { method, headers: { authorization: "Bearer good" } }), known)
  expect((await ask("GET")).status).toBe(405)
  expect((await ask("DELETE")).status).toBe(200)
})
