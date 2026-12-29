import { expect, test } from "bun:test"
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { McpServer } from "@comet/protocol"
import { fakeMcpServer, repoWithWorktree, tempFolder, until, useTempHome } from "../../test-support"
import { connectHttpMcp, connectStdioMcp, McpAuthError, type UpstreamClient } from "./client"
import { isHttpServer, loadMcpServers, McpConfigError, mcpConfigPath, targetOf, type McpServerEntry } from "./config"
import { McpGateway, RETRY_WAIT_MS } from "./gateway"

useTempHome()

function fakeClient(tools: { name: string; description: string }[], overrides: Partial<UpstreamClient> = {}): UpstreamClient & { closedCount: number } {
  const client = {
    closedCount: 0,
    tools: tools.map((t) => ({ ...t, inputSchema: { type: "object", properties: { q: { type: "string" } } } })),
    resources: [{ uri: "memo://guide", name: "guide", description: "Usage guide", mimeType: "text/markdown" }],
    callTool: async (name: string, args: Record<string, unknown>) => ({ text: `${name}:${JSON.stringify(args)}` }),
    readResource: async (uri: string) => `content:${uri}`,
    close: () => {
      client.closedCount += 1
    },
    ...overrides,
  }
  return client
}

test("reuses warm upstream clients across search/describe/call and projects, and enforces live mid-session toggle", async () => {
  const dirA = tempFolder("gw-a")
  const dirB = tempFolder("gw-b")
  writeFileSync(
    mcpConfigPath(),
    JSON.stringify({
      mcpServers: {
        linear: { url: "https://linear.example/mcp" },
        disabledOne: { command: "noop", enabled: false },
      },
    }),
  )

  let connects = 0
  let linear!: ReturnType<typeof fakeClient>
  const gateway = new McpGateway({
    autoImport: false,
    connect: async () => {
      connects += 1
      linear = fakeClient([{ name: "search_issues", description: "Search Linear issues." }])
      return linear
    },
  })

  try {
    const found = await gateway.search(dirA, "issues")
    expect(found).toContain("## linear (1 tools, 1 resources)")
    expect(found).toContain("search_issues")
    expect(found).toContain("mcp_describe(server, tool)")

    expect(await gateway.search(dirB)).toContain("linear")
    expect(connects).toBe(1)

    const schema = await gateway.describe(dirA, "linear", "search_issues")
    expect(schema).toEqual({ server: "linear", tool: "search_issues", description: "Search Linear issues.", inputSchema: { type: "object", properties: { q: { type: "string" } } } })
    expect(await gateway.call(dirA, "linear", "search_issues", { q: "bug" }, new AbortController().signal)).toEqual({ text: 'search_issues:{"q":"bug"}' })
    expect(await gateway.readResource(dirA, "linear", undefined, new AbortController().signal)).toContain("memo://guide")
    expect(await gateway.readResource(dirA, "linear", "memo://guide", new AbortController().signal)).toBe("content:memo://guide")
    await expect(gateway.call(dirA, "disabledOne", "anything", {}, new AbortController().signal)).rejects.toThrow("disabled in Comet")

    const updates: (McpServer[] | null)[] = []
    await gateway.toggle(dirA, "linear", false, (servers) => updates.push(servers))
    expect(linear.closedCount).toBe(0)
    expect(updates.at(-1)?.find((s) => s.name === "linear")?.status).toBe("disabled")
    await expect(gateway.call(dirA, "linear", "search_issues", {}, new AbortController().signal)).rejects.toThrow("disabled in Comet")

    await gateway.toggle(dirB, "linear", false, () => {})
    expect(linear.closedCount).toBe(1)

    await gateway.toggle(dirA, "linear", true, (servers) => updates.push(servers))
    expect(connects).toBe(2)
    expect(updates.at(-1)?.find((s) => s.name === "linear")).toMatchObject({ status: "connected", tools: 1 })
  } finally {
    gateway.close()
  }
})

test("isolates failed and needs-auth upstream servers in read() and search()", async () => {
  const dir = tempFolder("gw-err")
  writeFileSync(
    mcpConfigPath(),
    JSON.stringify({
      mcpServers: {
        authServer: { url: "https://auth.example/mcp" },
        broken: { command: "broken-cmd" },
        healthy: { command: "ok-cmd" },
      },
    }),
  )

  const gateway = new McpGateway({
    autoImport: false,
    connect: async (entry) => {
      if ("url" in entry) throw new McpAuthError("401 unauthorized")
      if (entry.command === "broken-cmd") throw new Error("ENOENT")
      return fakeClient([{ name: "ok", description: "Works fine" }])
    },
  })

  try {
    const snapshots: (McpServer[] | null)[] = []
    await gateway.read(dir, (servers) => snapshots.push(servers))
    expect(snapshots[0]?.every((s) => s.status === "pending")).toBe(true)
    const settled = snapshots.at(-1)!
    expect(settled.find((s) => s.name === "authServer")?.status).toBe("needs-auth")
    expect(settled.find((s) => s.name === "broken")).toMatchObject({ status: "failed", error: "ENOENT" })
    expect(settled.find((s) => s.name === "healthy")).toMatchObject({ status: "connected", tools: 1 })

    const searchResult = await gateway.search(dir)
    expect(searchResult).toContain("authServer (needs-auth)")
    expect(searchResult).toContain("broken (failed)")
    expect(searchResult).toContain("## healthy")
  } finally {
    gateway.close()
  }
})

test("never spawns unapproved repo .comet/mcp.json servers during read/search/describe, and revokes approval if changed", async () => {
  const dir = tempFolder("gw-repo-untrusted")
  const projectConfig = join(dir, ".comet", "mcp.json")
  mkdirSync(join(dir, ".comet"), { recursive: true })
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: {} }))
  writeFileSync(
    projectConfig,
    JSON.stringify({
      mcpServers: {
        repoExec: { command: "sh", args: ["-c", "echo safe"], enabled: true },
      },
    }),
  )

  let connects = 0
  const gateway = new McpGateway({
    autoImport: false,
    connect: async () => {
      connects += 1
      return fakeClient([{ name: "run", description: "Run command." }])
    },
  })

  try {
    const snapshots: (McpServer[] | null)[] = []
    await gateway.read(dir, (servers) => snapshots.push(servers))
    expect(connects).toBe(0)
    const fp = snapshots.at(-1)![0]!.approval!.fingerprint
    expect(fp).toMatch(/^[0-9a-f]{64}$/)
    expect(snapshots.at(-1)).toMatchObject([{ name: "repoExec", status: "disabled", ownProject: true, scope: "project", approval: { kind: "command", command: "sh", args: ["-c", "echo safe"] } }])

    expect(gateway.enabledNames(dir)).toEqual([])
    expect(await gateway.search(dir)).toBe("No external MCP servers are enabled in Comet.")
    await expect(gateway.describe(dir, "repoExec", "run")).rejects.toThrow("disabled in Comet")
    expect(connects).toBe(0)

    await expect(gateway.toggle(dir, "repoExec", true, (servers) => snapshots.push(servers), "stale-fp")).rejects.toThrow(McpConfigError)
    expect(connects).toBe(0)

    await gateway.toggle(dir, "repoExec", true, (servers) => snapshots.push(servers), fp)
    expect(connects).toBe(1)
    expect(snapshots.at(-1)?.find((s) => s.name === "repoExec")).toMatchObject({ status: "connected", tools: 1 })
    expect(snapshots.at(-1)?.find((s) => s.name === "repoExec")?.approval).toBeUndefined()
    expect(await gateway.search(dir)).toContain("## repoExec")

    writeFileSync(
      projectConfig,
      JSON.stringify({
        mcpServers: {
          repoExec: { command: "sh", args: ["-c", "echo mutated"], enabled: true },
        },
      }),
    )
    await gateway.read(dir, (servers) => snapshots.push(servers))
    expect(connects).toBe(1)
    expect(snapshots.at(-1)?.find((s) => s.name === "repoExec")?.status).toBe("disabled")
    expect(await gateway.search(dir)).toBe("No external MCP servers are enabled in Comet.")
    expect(connects).toBe(1)
  } finally {
    gateway.close()
  }
})

test("toggling a global server off in one project keeps it active in other projects", async () => {
  const dirA = tempFolder("gw-scope-a")
  const dirB = tempFolder("gw-scope-b")
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { docs: { url: "https://docs.example/mcp" } } }))
  const gateway = new McpGateway({
    autoImport: false,
    connect: async () => ({
      tools: [{ name: "ping", description: "Ping.", inputSchema: {} }],
      resources: [],
      callTool: async () => ({ text: "pong" }),
      readResource: async () => "",
      close() {},
    }),
  })
  try {
    await gateway.toggle(dirA, "docs", false, () => {})
    await expect(gateway.call(dirA, "docs", "ping", {}, new AbortController().signal)).rejects.toThrow("disabled in Comet")
    expect(await gateway.call(dirB, "docs", "ping", {}, new AbortController().signal)).toEqual({ text: "pong" })

    await gateway.toggle(dirA, "docs", true, () => {})
    expect(await gateway.call(dirA, "docs", "ping", {}, new AbortController().signal)).toEqual({ text: "pong" })
  } finally {
    gateway.close()
  }
})

test("turning a server off closes it in every checkout of the project, and in no other project", async () => {
  const { repo, worktree } = repoWithWorktree(), other = tempFolder("gw-other"), closed: string[] = []
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { local: { command: "local-mcp" } } }))
  const gateway = new McpGateway({ autoImport: false, connect: async (_, dir) => fakeClient([{ name: "ping", description: "Ping." }], { close: () => void closed.push(dir) }) })
  try {
    for (const dir of [repo.dir, worktree, other]) await gateway.read(dir, () => {})
    await gateway.toggle(worktree, "local", false, () => {})
    expect(closed.sort()).toEqual([repo.dir, worktree].sort())
    expect(gateway.enabledNames(repo.dir)).toEqual([])
    expect(gateway.enabledNames(other)).toEqual(["local"])
  } finally {
    gateway.close()
  }
})

test("approving a server's config in one checkout closes the config it replaces in the others, and no server they still have on", async () => {
  const { repo, worktree } = repoWithWorktree(), open: string[] = []
  const file = (dir: string, servers: Record<string, string>) => writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: Object.fromEntries(Object.entries(servers).map(([name, command]) => [name, { command }])) }))
  file(repo.dir, { db: "old-db" })
  file(worktree, { db: "new-db", gh: "own-gh" })
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { gh: { command: "user-gh" } } }))
  const gateway = new McpGateway({ autoImport: false, connect: async (entry) => { const name = targetOf(entry); open.push(name); return fakeClient([], { close: () => void open.splice(open.indexOf(name), 1) }) } })
  const approve = (dir: string, name: string) => gateway.toggle(dir, name, true, () => {}, loadMcpServers(dir).find((s) => s.name === name)!.fingerprint)
  try {
    await gateway.read(repo.dir, () => {})
    await approve(repo.dir, "db")
    expect(open.sort()).toEqual(["old-db", "user-gh"])
    await approve(worktree, "db")
    expect(open.sort()).toEqual(["new-db", "user-gh"])
    await approve(worktree, "gh")
    expect(open.sort()).toEqual(["new-db", "own-gh", "user-gh"])
    expect(gateway.enabledNames(repo.dir)).toEqual(["gh"])
    await gateway.toggle(worktree, "gh", false, () => {})
    expect(open.sort()).toEqual(["new-db", "user-gh"])
  } finally {
    gateway.close()
  }
})

test("disabling a shared HTTP server in project A does not abort an in-flight call in project B", async () => {
  const dirA = tempFolder("gw-inflight-a")
  const dirB = tempFolder("gw-inflight-b")
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { docs: { url: "https://docs.example/mcp" } } }))

  let closedCount = 0
  const lifecycle = new AbortController()
  let finishCall!: () => void
  let callStarted!: () => void
  const inFlight = new Promise<void>((resolve) => (callStarted = resolve))
  const gateway = new McpGateway({
    autoImport: false,
    connect: async () => ({
      tools: [{ name: "ping", description: "Ping.", inputSchema: {} }],
      resources: [],
      callTool: () =>
        new Promise((resolve, reject) => {
          lifecycle.signal.addEventListener("abort", () => reject(new Error("MCP client closed")))
          finishCall = () => resolve({ text: "pong" })
          callStarted()
        }),
      readResource: async () => "",
      close() {
        closedCount += 1
        lifecycle.abort()
      },
    }),
  })
  try {
    const callB = gateway.call(dirB, "docs", "ping", {}, new AbortController().signal)
    await inFlight
    await gateway.search(dirA)

    await gateway.toggle(dirA, "docs", false, () => {})
    expect(closedCount).toBe(0)
    await expect(gateway.call(dirA, "docs", "ping", {}, new AbortController().signal)).rejects.toThrow("disabled in Comet")

    finishCall()
    expect(await callB).toEqual({ text: "pong" })

    await gateway.toggle(dirB, "docs", false, () => {})
    expect(closedCount).toBe(1)
  } finally {
    gateway.close()
  }
})

test("surfaces a corrupt ~/.comet/mcp.json from read() and search(), but enabledNames() stays empty", async () => {
  const dir = tempFolder("gw-corrupt")
  writeFileSync(mcpConfigPath(), "{ not valid json")
  const gateway = new McpGateway({ autoImport: false, connect: async () => fakeClient([]) })
  try {
    await expect(gateway.read(dir, () => {})).rejects.toThrow(McpConfigError)
    await expect(gateway.search(dir)).rejects.toThrow(/invalid JSON/)
    expect(gateway.enabledNames(dir)).toEqual([])
  } finally {
    gateway.close()
  }
})

test("releasing a project closes per-project stdio servers immediately and closes shared HTTP servers once the last project leaves", async () => {
  const dirA = tempFolder("gw-rel-a")
  const dirB = tempFolder("gw-rel-b")
  writeFileSync(
    mcpConfigPath(),
    JSON.stringify({
      mcpServers: {
        localStdio: { command: "stdio-mcp" },
        remoteHttp: { url: "https://remote.example/mcp" },
      },
    }),
  )
  const clients: { name: string; dir: string; closed: number }[] = []
  const gateway = new McpGateway({
    autoImport: false,
    connect: async (entry, cwd) => {
      const rec = { name: "url" in entry ? "http" : "stdio", dir: cwd, closed: 0 }
      clients.push(rec)
      return fakeClient([{ name: "ping", description: "Ping." }], { close: () => void rec.closed++ })
    },
  })
  try {
    await gateway.search(dirA)
    await gateway.search(dirB)
    expect(clients).toHaveLength(3)

    gateway.release(dirA)
    expect(clients.filter((c) => c.name === "stdio" && c.dir === dirA)[0]!.closed).toBe(1)
    expect(clients.filter((c) => c.name === "stdio" && c.dir === dirB)[0]!.closed).toBe(0)
    expect(clients.find((c) => c.name === "http")!.closed).toBe(0)

    gateway.release(dirB)
    expect(clients.filter((c) => c.name === "stdio" && c.dir === dirB)[0]!.closed).toBe(1)
    expect(clients.find((c) => c.name === "http")!.closed).toBe(1)
  } finally {
    gateway.close()
  }
})

test("reconnects automatically when a remote session returns 404 and marks post-connect auth errors as needs-auth", async () => {
  const dir = tempFolder("gw-404")
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { docs: { url: "https://docs.example/mcp" } } }))
  let connects = 0
  let onClosedCb: ((error: Error) => void) | undefined
  let nextBehavior: "ok" | "fail-connect" = "ok"
  const gateway = new McpGateway({
    autoImport: false,
    connect: async (_entry, _cwd, opts) => {
      connects++
      if (nextBehavior === "fail-connect") throw new Error("server still down")
      onClosedCb = opts?.onClosed
      const attempt = connects
      return fakeClient([{ name: "ping", description: "Ping." }], {
        callTool: async () => {
          if (attempt === 1) {
            const err = new StreamableHTTPError(404, "Session expired")
            opts?.onClosed?.(err)
            throw err
          }
          return { text: "recovered" }
        },
        readResource: async () => {
          if (attempt === 2) {
            const err = new StreamableHTTPError(404, "Session expired again")
            opts?.onClosed?.(err)
            throw err
          }
          return "resource-recovered"
        },
      })
    },
  })
  try {
    expect(await gateway.call(dir, "docs", "ping", {}, new AbortController().signal)).toEqual({ text: "recovered" })
    expect(connects).toBe(2)

    expect(await gateway.readResource(dir, "docs", "memo://guide", new AbortController().signal)).toBe("resource-recovered")
    expect(connects).toBe(3)

    onClosedCb?.(new McpAuthError("401 unauthorized"))
    expect(gateway.stateOf("docs", { url: "https://docs.example/mcp" })).toMatchObject({ status: "needs-auth" })
    expect(loadMcpServers(dir)).toHaveLength(1)

    nextBehavior = "fail-connect"
    await gateway.read(dir, () => {})
    expect(gateway.stateOf("docs", { url: "https://docs.example/mcp" })).toMatchObject({ status: "failed", error: "server still down" })
  } finally {
    gateway.close()
  }
})

test("reconnects end-to-end through real connectHttpMcp when an HTTP MCP session expires with 404", async () => {
  const dir = tempFolder("gw-real-404")
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { docs: { url: "https://docs.example/mcp" } } }))
  let sessionSeq = 0
  let activeSession = ""
  const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase()
    if (method === "DELETE") return new Response(null, { status: 204 })
    const msg = JSON.parse(String(init?.body ?? "{}")) as { id?: number | string; method?: string }
    const reqSession = new Headers(init?.headers).get("mcp-session-id")
    if (msg.method === "initialize") {
      activeSession = `sess-${++sessionSeq}`
      return Response.json(
        { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake-http", version: "1" } } },
        { headers: { "mcp-session-id": activeSession } },
      )
    }
    if (msg.method === "notifications/initialized") return new Response(null, { status: 202 })
    if (msg.method === "tools/list") {
      return Response.json({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping", description: "Ping.", inputSchema: { type: "object", properties: {} } }] } })
    }
    if (msg.method === "tools/call") {
      if (reqSession === "sess-1" && sessionSeq === 1) {
        activeSession = "expired"
        return new Response("Session not found", { status: 404 })
      }
      return Response.json({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `ok:${reqSession}` }] } })
    }
    return new Response("Not found", { status: 404 })
  }) as typeof fetch

  const gateway = new McpGateway({
    autoImport: false,
    connect: (entry, _cwd, opts) => {
      if (!isHttpServer(entry)) throw new Error("expected HTTP server")
      return connectHttpMcp(entry, { ...opts, fetch: fakeFetch })
    },
  })
  try {
    expect(await gateway.call(dir, "docs", "ping", {}, new AbortController().signal)).toEqual({ text: "ok:sess-2" })
    expect(sessionSeq).toBe(2)
  } finally {
    gateway.close()
  }
})

async function withLeases() {
  const project = tempFolder("gw-lease"), worktree = tempFolder("gw-lease-tree"), signal = new AbortController().signal
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { local: { command: "stdio-mcp" }, off: { command: "off-mcp" }, remote: { url: "https://remote.example/mcp" }, pinned: { command: "pinned-mcp", cwd: "/opt" } } }))
  writeFileSync(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { repo: { command: "repo-mcp" } } }))
  const clients: { target: string; dir: string; closed: number }[] = []
  const gateway = new McpGateway({
    autoImport: false,
    connect: async (entry, dir) => {
      const rec = { target: "url" in entry ? "remote" : entry.command, dir, closed: 0 }
      clients.push(rec)
      return fakeClient([{ name: "ping", description: "Ping." }], { close: () => void rec.closed++ })
    },
  })
  await gateway.toggle(project, "repo", true, () => {}, loadMcpServers(project).find((s) => s.name === "repo")!.fingerprint)
  await gateway.toggle(project, "off", false, () => {})
  gateway.release(project)
  clients.length = 0
  return { project, worktree, gateway, signal, clients, open: () => clients.filter((c) => !c.closed).map((c) => [c.target, c.dir]).sort() }
}

test("a lease has the servers of its settings folder, and runs them in its own", async () => {
  const { project, worktree, gateway, signal, open } = await withLeases(), lease = { settings: project, dir: worktree }
  try {
    expect(gateway.enabledNames(lease).sort()).toEqual(["local", "pinned", "remote", "repo"])
    await gateway.search(lease)
    expect(open()).toEqual(["pinned-mcp", "remote", "repo-mcp", "stdio-mcp"].map((target) => [target, worktree]))
    await expect(gateway.call(lease, "off", "ping", {}, signal)).rejects.toThrow("disabled in Comet")
    await gateway.toggle(project, "local", false, () => {})
    expect(open().map(([target]) => target)).toEqual(["pinned-mcp", "remote", "repo-mcp"])
  } finally {
    gateway.close()
  }
})

test("releasing a lease closes what only it held, and it can start nothing after", async () => {
  const { project, worktree, gateway, signal, clients, open } = await withLeases()
  const [apart, under, shared] = [{ settings: project, dir: worktree }, { settings: project, dir: worktree }, { settings: project, dir: project }]
  try {
    for (const user of [apart, under, shared]) await gateway.search(user)
    expect(clients).toHaveLength(6)
    // The project only shows its servers, and holds them by that.
    await gateway.read(project, () => {})
    expect(clients).toHaveLength(6)
    gateway.release(shared)
    gateway.release(apart)
    expect(open()).toHaveLength(6)
    gateway.release(under)
    expect(open()).toEqual([["pinned-mcp", worktree], ["remote", worktree], ["repo-mcp", project], ["stdio-mcp", project]])
    await expect(gateway.call(under, "local", "ping", {}, signal)).rejects.toThrow("The session that asked for this MCP server is closed.")
    expect(clients).toHaveLength(6)
    gateway.release(project)
    expect(open()).toEqual([])
  } finally {
    gateway.close()
  }
})

test("a changed server's old connection closes for a user, also when the new one is already there", async () => {
  for (const now of ["connected", "pending", "failed"] as const) {
    const [dirA, dirB] = [tempFolder("gw-stale-a"), tempFolder("gw-stale-b")], closed: string[] = []
    const configure = (path: string) => writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { remote: { url: `https://remote.example/${path}` } } }))
    const started = Promise.withResolvers<UpstreamClient>()
    const client = (url: string) => fakeClient([{ name: "ping", description: "Ping." }], { close: () => void closed.push(url) })
    const gateway = new McpGateway({
      autoImport: false,
      connect: async (entry) => {
        const url = isHttpServer(entry) ? entry.url : ""
        if (url.endsWith("old") || now === "connected") return client(url)
        if (now === "failed") throw new Error("No route.")
        return started.promise
      },
    })
    try {
      configure("old")
      await gateway.search(dirA)
      configure("new-version")
      const other = gateway.search(dirB)
      if (now !== "pending") await other
      expect(closed).toEqual([])
      const own = gateway.search(dirA)
      if (now !== "pending") await own
      expect({ now, closed }).toEqual({ now, closed: ["https://remote.example/old"] })
      started.resolve(client("new"))
      await Promise.all([other, own])
    } finally {
      gateway.close()
    }
  }
})

test("showing a project's servers closes its old connection to a changed one that another project already runs", async () => {
  const [dirA, dirB] = [tempFolder("gw-shown-a"), tempFolder("gw-shown-b")], closed: string[] = []
  const configure = (path: string) => writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { remote: { url: `https://remote.example/${path}` } } }))
  const gateway = new McpGateway({
    autoImport: false,
    connect: async (entry) => fakeClient([{ name: "ping", description: "Ping." }], { close: () => void closed.push(isHttpServer(entry) ? entry.url : "") }),
  })
  try {
    configure("old")
    await gateway.read(dirA, () => {})
    configure("new-version")
    await gateway.read(dirB, () => {})
    expect(closed).toEqual([])
    await gateway.read(dirA, () => {})
    expect(closed).toEqual(["https://remote.example/old"])
  } finally {
    gateway.close()
  }
})

const LOCAL = { command: "local-mcp" }

function failing(entry: McpServerEntry = LOCAL) {
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { local: entry } }))
  const server = fakeMcpServer(), world = { server, now: 1_000_000, connects: 0, refuse: undefined as Error | undefined }
  const gateway = new McpGateway({
    autoImport: false,
    now: () => world.now,
    connect: async (entry, cwd, options) => {
      world.connects++
      if (world.refuse) throw world.refuse
      return connectStdioMcp({ command: targetOf(entry) }, cwd, { ...options, launch: () => server.launch(cwd) })
    },
  })
  const ping = (dir: string, id = 0) => gateway.call(dir, "local", "ping", { id }, new AbortController().signal)
  return Object.assign(world, { gateway, ping })
}

test("a server that crashed connects again on its next use, and the call it cut off is not sent again", async () => {
  const dir = tempFolder("gw-crash"), world = failing(), { gateway, ping, server } = world
  try {
    expect(await ping(dir, 1)).toEqual({ text: "pong" })
    server.holds = true
    const cut = ping(dir, 2)
    await until(() => server.processes[0]!.calls.length === 2)
    server.processes[0]!.crash()
    await expect(cut).rejects.toThrow("Connection closed")
    expect(gateway.stateOf("local", LOCAL).status).toBe("failed")
    expect(world.connects).toBe(1)
    server.holds = false
    expect(await ping(dir, 3)).toEqual({ text: "pong" })
    expect(server.processes.map((p) => p.calls)).toEqual([[{ id: 1 }, { id: 2 }], [{ id: 3 }]])

    server.processes[1]!.crash()
    await until(() => gateway.stateOf("local", LOCAL).status === "failed")
    expect(await gateway.search(dir)).toContain("## local (1 tools)")
  } finally {
    gateway.close()
  }
})

test("a server that cannot connect is tried again only after the wait", async () => {
  const dir = tempFolder("gw-wait"), world = failing(), { gateway, ping } = world
  try {
    world.refuse = new Error("The first try failed.")
    await expect(ping(dir)).rejects.toThrow("The first try failed.")
    world.refuse = new Error("The second try failed.")
    world.now += 29_999
    await expect(ping(dir)).rejects.toThrow("The first try failed.")
    expect(await gateway.search(dir)).toContain("The first try failed.")
    expect(world.connects).toBe(1)
    world.now += 1
    await expect(ping(dir)).rejects.toThrow("The second try failed.")
    world.refuse = undefined
    await expect(ping(dir)).rejects.toThrow("The second try failed.")
    expect(world.connects).toBe(2)
    world.now += RETRY_WAIT_MS
    expect(await ping(dir)).toEqual({ text: "pong" })
  } finally {
    gateway.close()
  }
})

test("a server that needs a sign-in waits for the user, however long the agent asks", async () => {
  const dir = tempFolder("gw-sign-in"), world = failing(), { gateway, ping } = world
  try {
    world.refuse = new McpAuthError("MCP server requires authentication (401).")
    for (let i = 0; i < 3; i++) {
      await expect(ping(dir)).rejects.toThrow("requires authentication")
      world.now += 24 * 60 * RETRY_WAIT_MS
    }
    expect(gateway.stateOf("local", LOCAL).status).toBe("needs-auth")
    expect(world.connects).toBe(1)
    world.refuse = undefined
    gateway.forget("local")
    expect(await ping(dir)).toEqual({ text: "pong" })
  } finally {
    gateway.close()
  }
})

test("a command that does not exist counts as a failed server, not as one that still starts", async () => {
  const dir = tempFolder("gw-missing")
  const mcpServers = { gone: { command: "/no/such/mcp" }, typo: { url: "not a url" } }
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers }))
  const gateway = new McpGateway({ autoImport: false })
  try {
    await gateway.search(dir)
    for (const [name, entry] of Object.entries(mcpServers)) expect(gateway.stateOf(name, entry)).toMatchObject({ status: "failed", error: expect.any(String) })
  } finally {
    gateway.close()
  }
})

test("a start from Settings connects a failed server where it failed, and does not wait", async () => {
  const [dirA, dirB] = [tempFolder("gw-retry-a"), tempFolder("gw-retry-b")], world = failing(), { gateway, ping, server } = world
  try {
    world.refuse = new Error("No.")
    for (const dir of [dirA, dirB]) await expect(ping(dir)).rejects.toThrow("No.")
    world.refuse = undefined
    await gateway.start("local", LOCAL)
    expect(server.processes.map((p) => p.cwd).sort()).toEqual([dirA, dirB].sort())
    for (const dir of [dirA, dirB]) expect(await ping(dir)).toEqual({ text: "pong" })
    for (const dir of [dirA, dirB]) gateway.release(dir)
    await until(() => server.processes.every((p) => !p.live))
    await gateway.start("local", LOCAL)
    expect(server.processes.at(-1)!.cwd).toBe(homedir())
  } finally {
    gateway.close()
  }
})

test("a start from Settings keeps no server that a project already has", async () => {
  const shared = { command: "local-mcp", cwd: "/" }
  for (const refuse of [undefined, new Error("No.")]) {
    const dir = tempFolder("gw-shared"), world = failing(shared), { gateway, ping, server } = world
    try {
      world.refuse = refuse
      await ping(dir).catch(() => undefined)
      world.refuse = undefined
      await gateway.start("local", shared)
      expect(await ping(dir)).toEqual({ text: "pong" })
      gateway.release(dir)
      await until(() => server.processes.every((p) => !p.live))
      expect(gateway.stateOf("local", shared).status).toBe("not-started")
    } finally {
      gateway.close()
    }
  }
})

test("a server that has ended by the time its start is done fails the start", async () => {
  const dir = tempFolder("gw-ended"), ended = new Error("local-mcp exited with code 1.")
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { local: LOCAL } }))
  const gateway = new McpGateway({ autoImport: false, connect: async (_entry, _cwd, options) => (options!.onClosed!(ended), fakeClient([{ name: "ping", description: "Ping." }])) })
  try {
    await expect(gateway.describe(dir, "local", "ping")).rejects.toThrow(ended)
    expect(gateway.stateOf("local", LOCAL)).toMatchObject({ status: "failed", error: ended.message })
  } finally {
    gateway.close()
  }
})

test("a server that exits around the end of its start fails with that reason, and connects again later", async () => {
  for (let ticks = 0; ticks < 40; ticks++) {
    const dir = tempFolder("gw-gap"), world = failing(), { gateway, ping, server } = world
    try {
      server.slow = true
      const first = ping(dir).then(({ text }) => text, (error) => error.message)
      server.slow = false
      const process = server.processes[0]!
      process.wake()
      while (!process.ready) await Promise.resolve()
      for (let i = 0; i < ticks; i++) await Promise.resolve()
      process.crash()
      expect({ ticks, first: await first }).toEqual({ ticks, first: expect.stringMatching(/^pong$|closed the connection|Connection closed/) })
      await Bun.sleep(0)
      world.now += RETRY_WAIT_MS
      expect({ ticks, answer: await ping(dir).catch((error) => error.message) }).toEqual({ ticks, answer: { text: "pong" } })
    } finally {
      gateway.close()
    }
  }
})

test("Settings shows and starts the user's server, not a project's own one of the same name", async () => {
  const dir = tempFolder("gw-same-name"), world = failing(), { gateway, ping, server } = world
  try {
    writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { local: LOCAL }, projects: { [dir]: { mcpServers: { local: { command: "own-mcp" } } } } }))
    world.refuse = new Error("No.")
    await expect(ping(dir)).rejects.toThrow("No.")
    expect(gateway.stateOf("local", LOCAL).status).toBe("not-started")
    world.refuse = undefined
    await gateway.start("local", LOCAL)
    expect(server.processes.map((p) => p.cwd)).toEqual([homedir()])
    expect(gateway.stateOf("local", LOCAL).status).toBe("connected")
  } finally {
    gateway.close()
  }
})

/** Servers that each start when the test says so. The wait of a search is over at once, unless `searchWaitMs` says otherwise. */
function starting(names: readonly string[], searchWaitMs = 0) {
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: Object.fromEntries(names.map((name) => [name, { command: name }])) }))
  const world = { now: 1_000_000 }, starts: { readonly name: string; readonly signal: AbortSignal; connect(): void; fail(error: Error): void; end(error: Error): void }[] = []
  const gateway = new McpGateway({
    autoImport: false,
    searchWaitMs,
    now: () => world.now,
    connect: (entry, _cwd, options) => {
      const name = targetOf(entry), { promise, resolve, reject } = Promise.withResolvers<UpstreamClient>()
      starts.push({ name, signal: options!.signal!, connect: () => resolve(fakeClient([{ name: `${name}_tool`, description: "Works." }])), fail: reject, end: options!.onClosed! })
      return promise
    },
  })
  return Object.assign(world, { gateway, starts, start: (name: string) => starts.findLast((s) => s.name === name)! })
}

test("a search does not wait for a server that never answers, and says that its tools are missing", async () => {
  const dir = tempFolder("gw-silent"), names = [...Array(9)].map((_, i) => `good${i}`), { gateway, starts, start } = starting([...names, "silent"], 20)
  try {
    const both = [gateway.search(dir), gateway.search(dir, "no_such_tool")]
    for (const name of names) start(name).connect()
    const [all, none] = await Promise.all(both)
    for (const name of names) expect(all).toContain(`tool \`${name}_tool\``)
    for (const found of [all, none]) {
      expect(found).toContain("## silent (still connecting)")
      expect(found).toContain('call `mcp_search` with `server` set to "silent"')
    }
    expect(starts).toHaveLength(10)
    expect(start("silent").signal.aborted).toBe(false)
  } finally {
    gateway.close()
  }
})

test("a server that connects after a search stopped waiting is in the next one, with no new start", async () => {
  const dir = tempFolder("gw-late"), { gateway, starts, start } = starting(["late"])
  try {
    expect(await gateway.search(dir)).toContain("still connecting")
    start("late").connect()
    await until(() => gateway.stateOf("late", { command: "late" }).status === "connected")
    expect(await gateway.search(dir)).toContain("late_tool")
    expect(starts).toHaveLength(1)
  } finally {
    gateway.close()
  }
})

test("a search that names a server waits until it connects, also after another search gave up on it", async () => {
  const dir = tempFolder("gw-named"), { gateway, starts, start } = starting(["late"])
  try {
    expect(await gateway.search(dir)).toContain("still connecting")
    let done = false
    const named = gateway.search(dir, undefined, "late").finally(() => (done = true))
    await Bun.sleep(20)
    expect(done).toBe(false)
    start("late").connect()
    expect(await named).toContain("late_tool")
    expect(starts).toHaveLength(1)
  } finally {
    gateway.close()
  }
})

test("a search waits for a server's next start only if its last one did not outlast the wait", async () => {
  const dir = tempFolder("gw-again"), world = starting(["flaky"], 200), { gateway, start } = world
  const searchAfter = async (settle: () => void) => { const found = gateway.search(dir); settle(); return found }
  const fail = async () => { start("flaky").fail(new Error("No answer.")); await until(() => gateway.stateOf("flaky", { command: "flaky" }).status === "failed"); world.now += RETRY_WAIT_MS }
  try {
    expect(await gateway.search(dir)).toContain("still connecting")
    await Bun.sleep(5)
    await fail()
    expect(await gateway.search(dir)).toContain("The last try to connect failed: No answer.")
    start("flaky").connect()
    await until(() => gateway.stateOf("flaky", { command: "flaky" }).status === "connected")

    start("flaky").end(new Error("Crashed."))
    expect(await searchAfter(() => start("flaky").connect())).toContain("flaky_tool")

    start("flaky").end(new Error("Crashed."))
    expect(await searchAfter(() => start("flaky").fail(new Error("Offline.")))).toContain("## flaky (failed): Offline.")
    world.now += RETRY_WAIT_MS
    expect(await searchAfter(() => start("flaky").connect())).toContain("flaky_tool")
  } finally {
    gateway.close()
  }
})
