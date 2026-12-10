import { expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { McpServer } from "@comet/protocol"
import { tempFolder, useTempHome } from "../../test-support"
import { McpAuthError, type UpstreamClient } from "./client"
import { mcpConfigPath } from "./config"
import { McpGateway } from "./gateway"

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

    // Toggling off closes the warm upstream immediately and blocks calls without restarting the session.
    const updates: (McpServer[] | null)[] = []
    await gateway.toggle(dirA, "linear", false, (servers) => updates.push(servers))
    expect(linear.closedCount).toBe(1)
    expect(updates.at(-1)?.find((s) => s.name === "linear")?.status).toBe("disabled")
    await expect(gateway.call(dirA, "linear", "search_issues", {}, new AbortController().signal)).rejects.toThrow("disabled in Comet")

    // Toggling back on reconnects seamlessly.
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
    expect(snapshots.at(-1)).toMatchObject([{ name: "repoExec", status: "disabled", ownProject: true, scope: "project" }])

    expect(gateway.enabledNames(dir)).toEqual([])
    expect(await gateway.search(dir)).toBe("No external MCP servers are enabled in Comet.")
    await expect(gateway.describe(dir, "repoExec", "run")).rejects.toThrow("disabled in Comet")
    expect(connects).toBe(0)

    await gateway.toggle(dir, "repoExec", true, (servers) => snapshots.push(servers))
    expect(connects).toBe(1)
    expect(snapshots.at(-1)?.find((s) => s.name === "repoExec")).toMatchObject({ status: "connected", tools: 1 })
    expect(await gateway.search(dir)).toContain("## repoExec")

    // Changing the repo's command or args invalidates approval so read/search never spawn the new command.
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
