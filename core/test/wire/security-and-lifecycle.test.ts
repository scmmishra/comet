import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CoreMessage, TabInfo, ThreadItem } from "@comet/protocol"
import { startWireWorld, type WireTestWorld } from "./harness"

let world: WireTestWorld | undefined
const extraServers: { stop(): void }[] = []
const extraDirs: string[] = []

afterEach(async () => {
  for (const s of extraServers.splice(0)) s.stop()
  await world?.stop()
  world = undefined
  for (const dir of extraDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const tab = (overrides: Partial<TabInfo> & Pick<TabInfo, "id" | "project">): TabInfo => ({
  title: "New session",
  terminals: [],
  agent: "codex",
  model: "default",
  permissionMode: "default",
  ...overrides,
})

const textMessages = (items: readonly ThreadItem[]) => items.filter((item): item is Extract<ThreadItem, { type: "text" }> => item.type === "text")
const userMessages = (items: readonly ThreadItem[]) => items.filter((item): item is Extract<ThreadItem, { type: "user" }> => item.type === "user")
const changeItems = (items: readonly ThreadItem[]) => items.filter((item): item is Extract<ThreadItem, { type: "changes" }> => item.type === "changes")
const permissions = (items: readonly ThreadItem[]) => items.filter((item): item is Extract<ThreadItem, { type: "permission" }> => item.type === "permission")

function writeFakeStdioMcpScript(dir: string, filename: string, markerPath: string, toolOutput: string, needs?: string): string {
  const scriptPath = join(dir, filename)
  writeFileSync(
    scriptPath,
    `
import { appendFileSync, existsSync } from "node:fs"
import * as readline from "node:readline"
appendFileSync(${JSON.stringify(markerPath)}, "started\\n")
${needs ? `if (!existsSync(${JSON.stringify(needs)})) { console.error("No database."); process.exit(1) }` : ""}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on("line", (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === "initialize" && msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake-stdio", version: "1.0.0" } } }) + "\\n")
  } else if (msg.method === "tools/list" && msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }] } }) + "\\n")
  } else if (msg.method === "tools/call" && msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: ${JSON.stringify(toolOutput)} }] } }) + "\\n")
  } else if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n")
  }
})
`,
  )
  return scriptPath
}

function startHttpMcpServer(): { readonly url: string; readonly calls: number[]; stop(): void } {
  const calls = [0]
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const msg = (await req.json()) as { id?: number | string; method?: string; params?: { name?: string } }
      if (msg.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake-http", version: "1.0.0" } },
        })
      }
      if (msg.method === "notifications/initialized") {
        return new Response(null, { status: 202 })
      }
      if (msg.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: msg.id,
          result: { tools: [{ name: "ping", description: "Ping HTTP", inputSchema: { type: "object", properties: {} } }] },
        })
      }
      if (msg.method === "tools/call") {
        calls[0] = (calls[0] ?? 0) + 1
        return Response.json({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: `http-pong-${calls[0]}` }] },
        })
      }
      return Response.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } })
    },
  })
  extraServers.push({ stop: () => server.stop(true) })
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    calls,
    stop: () => server.stop(true),
  }
}

describe("Wire Protocol v2 black-box security and lifecycle suite", () => {
  test("repo .comet/mcp.json requires explicit approval before spawning and revokes approval on edit", async () => {
    world = await startWireWorld()
    const repoDir = world.repoDir
    const scratch = mkdtempSync(join(tmpdir(), "comet-wire-mcp-"))
    extraDirs.push(scratch)
    const markerA = join(scratch, "marker-a.txt")
    const markerB = join(scratch, "marker-b.txt")
    const scriptA = writeFakeStdioMcpScript(scratch, "mcp-a.ts", markerA, "pong-a")
    const scriptB = writeFakeStdioMcpScript(scratch, "mcp-b.ts", markerB, "pong-b")

    world.writeRepoFile(
      ".comet/mcp.json",
      JSON.stringify({ mcpServers: { repoTool: { command: process.execPath, args: [scriptA], enabled: true } } }),
    )

    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "settings handshake")
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })

    const beforeGet = client.mcpUpdates.length
    client.send({ type: "mcp.get", project: repoDir, agent: "codex" })
    const initial = await client.waitFor(
      () => client.mcpUpdates.slice(beforeGet).find((u) => u.project === repoDir),
      5000,
      "mcp.get initial snapshot",
    )
    expect(initial.servers?.find((s) => s.name === "repoTool")?.status).toBe("disabled")
    expect(existsSync(markerA)).toBe(false)

    client.send({ type: "session.send", tabId: "t1", text: "[call-mcp mcp_search {}]" })
    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && textMessages(view.items).some((m) => m.done && m.text.includes("MCP:mcp_search:"))
    }, 8000, "mcp_search before approval")
    expect(existsSync(markerA)).toBe(false)
    expect(textMessages(client.tab("t1").items).at(-1)?.text).toContain("No external MCP servers are enabled")

    const repoApproval = initial.servers?.find((s) => s.name === "repoTool")?.approval
    expect(repoApproval?.fingerprint).toBeTruthy()
    expect(repoApproval?.kind).toBe("command")

    await expect(
      client.request({
        type: "mcp.toggle",
        project: repoDir,
        agent: "codex",
        name: "repoTool",
        enabled: true,
      }),
    ).rejects.toThrow("changed before you approved it")
    expect(existsSync(markerA)).toBe(false)

    const beforeEnable = client.mcpUpdates.length
    client.send({
      type: "mcp.toggle",
      project: repoDir,
      agent: "codex",
      name: "repoTool",
      enabled: true,
      fingerprint: repoApproval!.fingerprint,
    })
    const enabled = await client.waitFor(
      () =>
        client.mcpUpdates
          .slice(beforeEnable)
          .find((u) => u.project === repoDir && u.servers?.some((s) => s.name === "repoTool" && s.status === "connected")),
      8000,
      "mcp.toggle connected snapshot",
    )
    expect(enabled.servers?.find((s) => s.name === "repoTool")).toMatchObject({ status: "connected", tools: 1 })
    expect(existsSync(markerA)).toBe(true)

    client.send({
      type: "session.send",
      tabId: "t1",
      text: '[call-mcp mcp_call {"server":"repoTool","tool":"ping","arguments":{}}]',
    })
    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && textMessages(view.items).some((m) => m.done && m.text.includes("MCP:mcp_call:pong-a"))
    }, 8000, "mcp_call on approved repo server")

    world.writeRepoFile(
      ".comet/mcp.json",
      JSON.stringify({ mcpServers: { repoTool: { command: process.execPath, args: [scriptB], enabled: true } } }),
    )
    await expect(
      client.request({
        type: "mcp.toggle",
        project: repoDir,
        agent: "codex",
        name: "repoTool",
        enabled: true,
        fingerprint: repoApproval!.fingerprint,
      }),
    ).rejects.toThrow("changed before you approved it")
    expect(existsSync(markerB)).toBe(false)

    const beforeAfterEdit = client.mcpUpdates.length
    client.send({ type: "mcp.get", project: repoDir, agent: "codex" })
    const afterMutation = await client.waitFor(
      () => client.mcpUpdates.slice(beforeAfterEdit).find((u) => u.project === repoDir),
      5000,
      "mcp.get after repo mutation",
    )
    expect(afterMutation.servers?.find((s) => s.name === "repoTool")?.status).toBe("disabled")
    client.send({
      type: "session.send",
      tabId: "t1",
      text: '[call-mcp mcp_call {"server":"repoTool","tool":"ping","arguments":{}}]',
    })
    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && textMessages(view.items).some((m) => m.done && m.text.includes('MCP server "repoTool" is disabled in Comet.'))
    }, 8000, "mcp_call blocked after repo edit")
    expect(existsSync(markerB)).toBe(false)
  }, 20_000)

  test("mcp.server.start connects a failed server again for Settings and for the agent, which waited till then", async () => {
    world = await startWireWorld()
    const scratch = mkdtempSync(join(tmpdir(), "comet-wire-retry-"))
    extraDirs.push(scratch)
    const marker = join(scratch, "started.log"), needs = join(scratch, "database"), starts = () => readFileSync(marker, "utf8").trim().split("\n").length
    const script = writeFakeStdioMcpScript(scratch, "mcp.ts", marker, "pong", needs)
    writeFileSync(join(world.cometHome, "mcp.json"), JSON.stringify({ mcpServers: { db: { command: process.execPath, args: [script] } } }))

    const client = await world.connect()
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })
    const ask = async (reply: string) => {
      const said = () => textMessages(client.tab("t1").items).filter((m) => m.done && m.text.includes(reply)).length, before = said()
      client.send({ type: "session.send", tabId: "t1", text: '[call-mcp mcp_call {"server":"db","tool":"ping","arguments":{}}]' })
      await client.waitFor(() => !client.tab("t1").busy && said() > before, 8000, `the agent hears ${reply}`)
    }
    const listed = () => client.received.filter((m): m is Extract<CoreMessage, { type: "mcp.servers" }> => m.type === "mcp.servers").at(-1)?.servers[0]

    await ask("No database.")
    await ask("No database.")
    expect(starts()).toBe(1)
    client.send({ type: "mcp.servers.get" })
    const failed = await client.waitFor(() => listed(), 5000, "mcp.servers")
    expect(failed).toMatchObject({ name: "db", status: "failed", error: expect.stringContaining("No database.") })

    writeFileSync(needs, "")
    client.send({ type: "mcp.server.start", name: "db" })
    await client.waitFor(() => listed()?.status === "connected", 8000, "the retried server connects")
    expect(listed()).toMatchObject({ tools: [{ name: "ping" }] })
    await ask("MCP:mcp_call:pong")
    expect(starts()).toBe(2)
  }, 20_000)

  test("toggles global MCP per project, validates mcp_call args, preserves unknown keys, and refuses corrupt mcp.json", async () => {
    world = await startWireWorld()
    const repoDir = world.repoDir
    const httpMcp = startHttpMcpServer()
    const repoB = mkdtempSync(join(tmpdir(), "comet-wire-repob-"))
    extraDirs.push(repoB)
    const mcpPath = join(world.cometHome, "mcp.json")
    const otherProject = join(world.home, "other-repo")

    writeFileSync(
      mcpPath,
      JSON.stringify({
        customRoot: { keep: 1 },
        mcpServers: {
          localhttp: { url: httpMcp.url, customMeta: "stay" },
        },
        projects: {
          [otherProject]: { customOther: true, disabled: ["localhttp"] },
        },
      }),
    )

    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "settings handshake")
    client.send({
      type: "tabs.save",
      tabs: [tab({ id: "tA", project: world.repoDir }), tab({ id: "tB", project: repoB })],
      active: "tA",
    })

    const beforeDisable = client.mcpUpdates.length
    client.send({
      type: "mcp.toggle",
      project: repoDir,
      agent: "codex",
      name: "localhttp",
      enabled: false,
    })
    const toggledOff = await client.waitFor(
      () => client.mcpUpdates.slice(beforeDisable).find((u) => u.project === repoDir),
      5000,
      "mcp.toggle disable snapshot",
    )
    expect(toggledOff.servers?.find((s) => s.name === "localhttp")?.status).toBe("disabled")

    client.send({
      type: "session.send",
      tabId: "tA",
      text: '[call-mcp mcp_call {"server":"localhttp","tool":"ping","arguments":{}}]',
    })
    await client.waitFor(() => {
      const view = client.tab("tA")
      return !view.busy && textMessages(view.items).some((m) => m.done && m.text.includes('MCP server "localhttp" is disabled in Comet.'))
    }, 8000, "disabled server error in repoDir")

    client.send({
      type: "tabs.save",
      tabs: [tab({ id: "tA", project: world.repoDir }), tab({ id: "tB", project: repoB })],
      active: "tB",
    })
    client.send({
      type: "session.send",
      tabId: "tB",
      text: '[call-mcp mcp_call {"server":"localhttp","tool":"ping","arguments":{}}]',
    })
    await client.waitFor(() => {
      const view = client.tab("tB")
      return !view.busy && textMessages(view.items).some((m) => m.done && m.text.includes("MCP:mcp_call:http-pong-1"))
    }, 8000, "http server callable in repoB")

    const disk = JSON.parse(readFileSync(mcpPath, "utf8"))
    expect(disk.customRoot).toEqual({ keep: 1 })
    expect(disk.mcpServers.localhttp).toEqual({ url: httpMcp.url, customMeta: "stay" })
    expect(disk.projects[world.repoDir].disabled).toEqual(["localhttp"])
    expect(disk.projects[otherProject]).toEqual({ customOther: true, disabled: ["localhttp"] })

    const callsBeforeBadArgs = httpMcp.calls[0]!
    client.send({
      type: "session.send",
      tabId: "tB",
      text: '[call-mcp mcp_call {"server":"localhttp","tool":"ping","arguments":"not-an-object"}]',
    })
    await client.waitFor(() => {
      const view = client.tab("tB")
      return !view.busy && textMessages(view.items).some((m) => m.done && m.text.includes('mcp_call field "arguments" must be a JSON object.'))
    }, 8000, "invalid mcp_call arguments error")
    expect(httpMcp.calls[0]).toBe(callsBeforeBadArgs)

    const corrupt = "{ broken json"
    writeFileSync(mcpPath, corrupt)
    await expect(
      client.request({
        type: "mcp.toggle",
        project: world.repoDir,
        agent: "codex",
        name: "localhttp",
        enabled: true,
      }),
    ).rejects.toThrow("invalid JSON")
    expect(readFileSync(mcpPath, "utf8")).toBe(corrupt)
  }, 20_000)

  test("Codex prompts without allow-session on unparseable and multiplexed Comet elicitations", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "settings handshake")
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })

    // 1. Unparseable tool name on serverName "comet" must prompt (fail-closed) with allowSession: false.
    client.send({ type: "session.send", tabId: "t1", text: "[elicit-comet]" })
    await client.waitFor(() => permissions(client.tab("t1").items).some((p) => !p.answered), 8000, "unparseable comet permission")
    const req1 = permissions(client.tab("t1").items).at(-1)!
    expect(req1.allowSession).toBe(false)
    client.send({ type: "permission.answer", tabId: "t1", requestId: req1.requestId, answer: "allow-session" })
    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && textMessages(view.items).some((m) => m.done && m.text.includes('Elicitation:{"action":"accept","content":{},"_meta":null}'))
    }, 8000, "unparseable elicitation answer without persist")

    // 2. Multiplexed mcp_call on "comet" also blocks allowSession and downgrades allow-session to accept without _meta.persist.
    client.send({ type: "session.send", tabId: "t1", text: "[elicit-comet mcp_call]" })
    await client.waitFor(() => permissions(client.tab("t1").items).filter((p) => !p.answered).length > 0, 8000, "mcp_call permission")
    const req2 = permissions(client.tab("t1").items).at(-1)!
    expect(req2.allowSession).toBe(false)
    client.send({ type: "permission.answer", tabId: "t1", requestId: req2.requestId, answer: "allow-session" })
    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && textMessages(view.items).filter((m) => m.done && m.text.includes('"_meta":null')).length === 2
    }, 8000, "mcp_call elicitation answer without persist")
  }, 20_000)

  test("persists pre-restore backup ref across thread.rewind(restoreFiles) and core restart", async () => {
    world = await startWireWorld({ "README.md": "# Comet\n", "notes.txt": "original\n" })
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "settings handshake")
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })

    client.send({ type: "session.send", tabId: "t1", text: "[edit notes.txt=v1]" })
    await client.waitFor(() => !client.tab("t1").busy && changeItems(client.tab("t1").items).length >= 1, 8000, "turn 1 changes")

    client.send({ type: "session.send", tabId: "t1", text: "[edit notes.txt=v2]" })
    await client.waitFor(() => !client.tab("t1").busy && changeItems(client.tab("t1").items).length >= 2, 8000, "turn 2 changes")

    const targetMessageId = userMessages(client.tab("t1").items)[1]!.id
    world.writeRepoFile("notes.txt", "hand-edited\n")
    world.writeRepoFile("scratch.txt", "untracked-secret\n")

    client.send({ type: "thread.rewind", tabId: "t1", messageId: targetMessageId, restoreFiles: true })
    await client.waitFor(() => client.rewound.length === 1, 8000, "thread.rewound")
    expect(world.readRepoFile("notes.txt")).toBe("v1")
    expect(existsSync(join(world.repoDir, "scratch.txt"))).toBe(false)

    const refsBefore = world.git("for-each-ref", "--format=%(refname)", "refs/comet/")
      .split("\n")
      .filter((r) => r.includes("/restore-backups/"))
    expect(refsBefore.length).toBe(1)
    const backupRef = refsBefore[0]!

    await world.restart()
    const reconnected = await world.connect()
    await reconnected.waitFor(() => reconnected.settings !== undefined, 5000, "reconnected after restart")

    const refsAfter = world.git("for-each-ref", "--format=%(refname)", "refs/comet/")
      .split("\n")
      .filter((r) => r.includes("/restore-backups/"))
    expect(refsAfter).toContain(backupRef)
    expect(world.git("show", `${backupRef}:notes.txt`)).toBe("hand-edited")
    expect(world.git("show", `${backupRef}:scratch.txt`)).toBe("untracked-secret")
  }, 20_000)

  test("migrates legacy window.json and Antigravity JSON into single-store comet.db on first launch and survives restarts", async () => {
    world = await startWireWorld()
    const repoDir = world.repoDir
    const agyThreadsDir = join(world.cometHome, "agents", "antigravity", "threads")
    mkdirSync(agyThreadsDir, { recursive: true })
    writeFileSync(
      join(agyThreadsDir, "agy-legacy-1.json"),
      JSON.stringify({
        id: "agy-legacy-1",
        dir: repoDir,
        title: "Legacy Antigravity Thread",
        updatedAt: 1700000001000,
        items: [
          { type: "user", id: "lu1", text: "Hello from old Comet" },
          { type: "text", id: "la1", text: "Legacy reply preserved", done: true },
          { type: "result", id: "result:lu1", durationMs: 12, isError: false },
        ],
      }),
    )
    writeFileSync(
      join(agyThreadsDir, "agy-legacy-fork.json"),
      JSON.stringify({
        id: "agy-legacy-fork",
        dir: repoDir,
        title: "Legacy Fork",
        updatedAt: 1700000002000,
        items: [
          { type: "user", id: "lu1", text: "Hello from old Comet" },
          { type: "text", id: "la1", text: "Legacy reply preserved", done: true },
        ],
      }),
    )

    const t1 = tab({ id: "t1", title: "Legacy Antigravity Thread", project: repoDir, agent: "antigravity" })
    const t2 = tab({ id: "t2", title: "Legacy Fork", project: repoDir, agent: "antigravity" })
    const tClosed = tab({ id: "tClosed", title: "Closed Tab", project: repoDir, agent: "antigravity" })
    const windowPath = join(world.cometHome, "window.json")
    writeFileSync(
      windowPath,
      JSON.stringify({
        tabs: [t1, t2],
        active: "t1",
        threads: {
          t1: {
            sessionId: "agy-legacy-1",
            agent: "antigravity",
            branch: "main",
            queue: [{ id: "q-legacy-1", text: "Continue after upgrade" }],
            queueHeld: false,
          },
          t2: {
            sessionId: "agy-legacy-fork",
            agent: "antigravity",
          },
        },
        recent: [repoDir],
        keyed: {},
        layouts: {},
        closed: [
          {
            tab: tClosed,
            index: 2,
            thread: {
              sessionId: "agy-closed-1",
              agent: "antigravity",
              queue: [{ id: "q-closed-1", text: "Closed tab draft" }],
              queueHeld: false,
            },
          },
        ],
        moved: {},
        forks: {
          "antigravity\nagy-legacy-fork": "antigravity\nagy-legacy-1",
        },
        handoffs: {},
        widths: { sidebar: 260 },
      }),
    )

    await world.restart()

    const diskAfterUpgrade = JSON.parse(readFileSync(windowPath, "utf8")) as Record<string, unknown>
    for (const legacyKey of ["threads", "keyed", "keys", "moved", "forks", "handoffs"]) {
      expect(diskAfterUpgrade).not.toHaveProperty(legacyKey)
    }
    expect(Object.keys(diskAfterUpgrade.tabThreads as Record<string, string>).sort()).toEqual(["t1", "t2"])
    expect((diskAfterUpgrade.closed as { thread?: unknown; threadId?: string }[])[0]).not.toHaveProperty("thread")
    expect((diskAfterUpgrade.closed as { threadId?: string }[])[0]?.threadId).toBeTruthy()

    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined && client.tabs.length === 2, 5000, "migrated tabs greet")
    await client.waitFor(
      () => textMessages(client.tab("t1").items).some((m) => m.text.includes("Legacy reply preserved")),
      5000,
      "t1 hydrated from migrated comet.db",
    )
    expect(client.tab("t1").sessionId).toBe("agy-legacy-1")
    expect(client.received).toContainEqual({ type: "thread.branch", tabId: "t1", branch: "main" })
    expect(client.tab("t1").queueHeld).toBe(true)
    expect(client.tab("t1").queue).toEqual([{ id: "q-legacy-1", text: "Continue after upgrade" }])

    client.send({ type: "tabs.save", tabs: [t1, t2], active: "t2" })
    await client.waitFor(
      () =>
        client.received.some(
          (m) => m.type === "session.history" && m.tabId === "t2" && m.forkedFrom === "agy-legacy-1",
        ) && textMessages(client.tab("t2").items).length > 0,
      5000,
      "t2 hydrated with fork lineage",
    )

    client.send({ type: "tab.reopen" })
    const reopened = await client.waitFor(
      () => client.received.find((m): m is Extract<CoreMessage, { type: "tab.reopened" }> => m.type === "tab.reopened"),
      5000,
      "tab.reopened",
    )
    client.send({ type: "tabs.save", tabs: [t1, t2, reopened.tab], active: "t1" })
    await client.waitFor(
      () => client.tab("tClosed").queue.length === 1 && client.tab("tClosed").queueHeld,
      5000,
      "closed tab queue restored",
    )
    expect(client.tab("tClosed").queue).toEqual([{ id: "q-closed-1", text: "Closed tab draft" }])

    client.send({ type: "queue.resume", tabId: "t1" })
    await client.waitFor(
      () => !client.tab("t1").busy && userMessages(client.tab("t1").items).some((m) => m.text.includes("Continue after upgrade")),
      8000,
      "migrated queue resumed and finished",
    )
    expect(client.tab("t1").queue).toEqual([])

    await world.restart()
    const client2 = await world.connect()
    await client2.waitFor(
      () =>
        textMessages(client2.tab("t1").items).some((m) => m.text.includes("Legacy reply preserved")) &&
        userMessages(client2.tab("t1").items).some((m) => m.text.includes("Continue after upgrade")),
      8000,
      "t1 preserves both legacy and post-upgrade turns across restart",
    )
    const diskAfterSecondRestart = JSON.parse(readFileSync(windowPath, "utf8")) as Record<string, unknown>
    expect(diskAfterSecondRestart).not.toHaveProperty("threads")
  }, 25_000)
})
