import { expect, test } from "bun:test"
import type { Process } from "../../platform/process"
import { memoryTransport } from "../../platform/memory-transport"
import { until } from "../../test-support"
import { connectHttpMcp, connectStdioMcp, isSessionExpiredError, McpAuthError } from "./client"

function fakeStdioProcess(onMessage: (message: { id?: number | string; method?: string; params?: Record<string, unknown> }, say: (msg: object) => void, close: () => void) => void) {
  const exited = Promise.withResolvers<number>()
  let closed = false
  const finish = () => {
    if (closed) return
    closed = true
    mem.hangUp()
    exited.resolve(0)
  }
  const mem = memoryTransport((line) => {
    const parsed = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> }
    onMessage(parsed, mem.say, finish)
  })
  const proc: Process = {
    lines: mem.transport.lines,
    write: mem.transport.write,
    close: finish,
    stderr: () => "",
    onStderrLine: () => {},
    exited: exited.promise,
  }
  return { proc, say: mem.say, crash: () => { closed = true; mem.hangUp(); exited.resolve(1) } }
}

test("stdio MCP client handshakes, paginates tools/resources, calls tools, handles aborts, and reports close", async () => {
  const seen: string[] = []
  let closedError: Error | undefined
  const fake = fakeStdioProcess((msg, say) => {
    seen.push(msg.method ?? "")
    if (msg.method === "initialize") {
      return say({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "fake", version: "1" } } })
    }
    if (msg.method === "tools/list") {
      const cursor = msg.params?.cursor
      if (!cursor) return say({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }], nextCursor: "p2" } })
      return say({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "fail", description: "Fail" }] } })
    }
    if (msg.method === "resources/list") {
      return say({ jsonrpc: "2.0", id: msg.id, result: { resources: [{ uri: "file:///a.txt", name: "a.txt", mimeType: "text/plain" }] } })
    }
    if (msg.method === "tools/call") {
      if (msg.params?.name === "ping") return say({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "pong" }] } })
      if (msg.params?.name === "fail") return say({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "boom" }], isError: true } })
    }
    if (msg.method === "resources/read") {
      return say({ jsonrpc: "2.0", id: msg.id, result: { contents: [{ uri: "file:///a.txt", text: "hello" }] } })
    }
  })

  const client = await connectStdioMcp(
    { command: "fake-mcp" },
    "/repo",
    { launch: () => fake.proc, onClosed: (err) => (closedError = err) },
  )
  expect(seen.slice(0, 4)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list"])
  expect(client.tools.map((t) => t.name)).toEqual(["ping", "fail"])
  expect(client.resources).toEqual([{ uri: "file:///a.txt", name: "a.txt", mimeType: "text/plain" }])

  expect(await client.callTool("ping", {}, new AbortController().signal)).toEqual({ text: "pong" })
  expect(await client.callTool("fail", {}, new AbortController().signal)).toEqual({ text: "boom", isError: true })
  expect(await client.readResource("file:///a.txt", new AbortController().signal)).toBe("hello")

  const abort = new AbortController()
  const slow = client.callTool("slow", {}, abort.signal)
  abort.abort()
  await expect(slow).rejects.toThrow(/abort|cancel/i)

  fake.crash()
  await until(() => closedError !== undefined)
  expect(closedError).toBeDefined()
  client.close()
})

test("stdio MCP client treats unsupported resources/list (-32601) as empty and cleans up on connect timeout", async () => {
  const fake = fakeStdioProcess((msg, say) => {
    if (msg.method === "initialize") return say({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } })
    if (msg.method === "tools/list") return say({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } })
    if (msg.method === "resources/list") return say({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } })
  })
  const client = await connectStdioMcp({ command: "no-resources" }, "/repo", { launch: () => fake.proc })
  expect(client.resources).toEqual([])
  client.close()

  let timedOutClosed = false
  const hanging = fakeStdioProcess(() => {})
  const origClose = hanging.proc.close
  hanging.proc.close = () => {
    timedOutClosed = true
    origClose()
  }
  await expect(connectStdioMcp({ command: "hang" }, "/repo", { launch: () => hanging.proc, connectTimeoutMs: 25 })).rejects.toThrow("timed out")
  expect(timedOutClosed).toBe(true)
})

test("HTTP MCP client handles JSON, SSE text/event-stream, session id DELETE, and 401 McpAuthError", async () => {
  let deletedSession: string | null = null
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") === "Bearer bad") return new Response("Unauthorized", { status: 401 })
      if (request.method === "DELETE") {
        deletedSession = request.headers.get("mcp-session-id")
        return new Response(null, { status: 200 })
      }
      const msg = (await request.json()) as { id?: number; method: string; params?: Record<string, unknown> }
      if (msg.method === "notifications/initialized") return new Response(null, { status: 202 })
      if (msg.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { tools: {} } } }), {
          headers: { "content-type": "application/json", "mcp-session-id": "sess-1" },
        })
      }
      if (msg.method === "tools/list") {
        expect(request.headers.get("mcp-session-id")).toBe("sess-1")
        return Response.json({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }] } })
      }
      if (msg.method === "resources/list") {
        return Response.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } })
      }
      if (msg.method === "tools/call") {
        const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `hi ${msg.params?.arguments && (msg.params.arguments as { who?: string }).who}` }] } })}\n\n`
        return new Response(sse, { headers: { "content-type": "text/event-stream" } })
      }
      return new Response("Not Found", { status: 404 })
    },
  })

  try {
    const url = `http://127.0.0.1:${server.port}/mcp`
    await expect(connectHttpMcp({ url, headers: { authorization: "Bearer bad" } })).rejects.toBeInstanceOf(McpAuthError)

    const client = await connectHttpMcp({ url, headers: { authorization: "Bearer good" } })
    expect(client.tools.map((t) => t.name)).toEqual(["echo"])
    expect(client.resources).toEqual([])
    expect(await client.callTool("echo", { who: "comet" }, new AbortController().signal)).toEqual({ text: "hi comet" })
    client.close()
    await until(() => deletedSession === "sess-1")
  } finally {
    server.stop(true)
  }
})

function bearerServer(accepted: string) {
  const seen: { method: string; authorization: string | null }[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const authorization = request.headers.get("authorization")
      seen.push({ method: request.method, authorization })
      if (authorization !== `Bearer ${accepted}`) return new Response("Unauthorized", { status: 401 })
      if (request.method === "DELETE") return new Response(null, { status: 200 })
      const msg = (await request.json()) as { id?: number; method: string }
      if (msg.method === "notifications/initialized") return new Response(null, { status: 202 })
      const result = msg.method === "initialize" ? { capabilities: {} } : msg.method === "tools/list" ? { tools: [] } : { resources: [] }
      return Response.json({ jsonrpc: "2.0", id: msg.id, result }, { headers: { "mcp-session-id": "sess-1" } })
    },
  })
  return { server, seen, url: `http://127.0.0.1:${server.port}/mcp` }
}

test("HTTP MCP client sends the OAuth token, refreshes once on 401, and signs the DELETE", async () => {
  const fake = bearerServer("fresh")
  try {
    let current = "stale"
    let refreshes = 0
    const auth = {
      token: async () => current,
      refresh: async () => {
        refreshes++
        current = "fresh"
        return current
      },
    }
    const client = await connectHttpMcp({ url: fake.url }, { auth })
    expect(refreshes).toBe(1)
    expect(fake.seen.slice(0, 2).map((entry) => entry.authorization)).toEqual(["Bearer stale", "Bearer fresh"])
    client.close()
    await until(() => fake.seen.some((entry) => entry.method === "DELETE"))
    expect(fake.seen.find((entry) => entry.method === "DELETE")!.authorization).toBe("Bearer fresh")

    let failedRefreshes = 0
    const signedOut = { token: async () => "stale", refresh: async () => (failedRefreshes++, undefined) }
    await expect(connectHttpMcp({ url: fake.url }, { auth: signedOut })).rejects.toBeInstanceOf(McpAuthError)
    expect(failedRefreshes).toBe(1)
  } finally {
    fake.server.stop(true)
  }
})

test("HTTP MCP client skips OAuth when the config sets an Authorization header", async () => {
  const fake = bearerServer("static")
  try {
    const auth = {
      token: async () => {
        throw new Error("token() should not run")
      },
      refresh: async () => {
        throw new Error("refresh() should not run")
      },
    }
    const client = await connectHttpMcp({ url: fake.url, headers: { Authorization: "Bearer static" } }, { auth })
    expect(fake.seen.every((entry) => entry.authorization === "Bearer static")).toBe(true)
    client.close()
  } finally {
    fake.server.stop(true)
  }
})

test("HTTP MCP client closes and surfaces session expiry (404) and auth failure (401) during tool calls", async () => {
  let expire = false
  let unauthorized = false
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (unauthorized) return new Response("Unauthorized", { status: 401 })
      if (request.method === "DELETE") return new Response(null, { status: 200 })
      const msg = (await request.json()) as { id?: number; method: string }
      if (msg.method === "notifications/initialized") return new Response(null, { status: 202 })
      if (expire && msg.method === "tools/call") return new Response("Session not found", { status: 404 })
      const result = msg.method === "initialize" ? { capabilities: { tools: {} } } : msg.method === "tools/list" ? { tools: [{ name: "ping", description: "Ping", inputSchema: {} }] } : { content: [{ type: "text", text: "ok" }] }
      return Response.json({ jsonrpc: "2.0", id: msg.id, result }, { headers: { "mcp-session-id": "sess-1" } })
    },
  })

  try {
    const url = `http://127.0.0.1:${server.port}/mcp`
    const closedErrors: Error[] = []
    const client = await connectHttpMcp({ url }, { onClosed: (err) => closedErrors.push(err) })
    expire = true
    const err404 = await client.callTool("ping", {}, new AbortController().signal).catch((e) => e)
    expect(isSessionExpiredError(err404)).toBe(true)
    expect(closedErrors).toHaveLength(1)
    expect(isSessionExpiredError(closedErrors[0])).toBe(true)

    expire = false
    const closedAuth: Error[] = []
    const authed = await connectHttpMcp({ url }, { onClosed: (err) => closedAuth.push(err) })
    unauthorized = true
    await expect(authed.readResource("memo://a", new AbortController().signal)).rejects.toBeInstanceOf(McpAuthError)
    expect(closedAuth).toHaveLength(1)
    expect(closedAuth[0]).toBeInstanceOf(McpAuthError)
  } finally {
    server.stop(true)
  }
})
