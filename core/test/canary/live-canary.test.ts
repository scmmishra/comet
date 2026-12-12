import { afterEach, expect, test } from "bun:test"
import type { AgentId, CoreReady, TabInfo, ThreadItem } from "@comet/protocol"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { ReferenceWireClient } from "../wire/client"

const LIVE = process.env.COMET_LIVE_CANARY === "1"
const MAIN_TS = resolve(import.meta.dir, "..", "..", "src", "main.ts")

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn()
})

test.skipIf(!LIVE)(
  "live canary verifies basic turn round-trip on locally signed-in agents",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "comet-canary-"))
    const cometHome = join(root, "comet")
    const repo = join(root, "repo")
    mkdirSync(cometHome, { recursive: true })
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, "README.md"), "# Canary\n")
    Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: repo })
    Bun.spawnSync(["git", "config", "user.email", "canary@example.com"], { cwd: repo })
    Bun.spawnSync(["git", "config", "user.name", "Canary"], { cwd: repo })
    Bun.spawnSync(["git", "add", "."], { cwd: repo })
    Bun.spawnSync(["git", "commit", "-q", "-m", "init"], { cwd: repo })

    // macOS caps a socket path at 103 bytes, so the socket lives in /tmp, not the system temp folder.
    const socketRoot = mkdtempSync("/tmp/cc-")
    const { COMET_HOME: _, COMET_SOCKET: __, ...inherited } = process.env
    const child = Bun.spawn([process.execPath, MAIN_TS], {
      env: { ...inherited, COMET_HOME: cometHome, COMET_SOCKET: join(socketRoot, "core.sock") },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
    cleanups.push(async () => {
      child.kill("SIGTERM")
      await Promise.race([child.exited, Bun.sleep(2000)])
      child.kill("SIGKILL")
      rmSync(root, { recursive: true, force: true })
      rmSync(socketRoot, { recursive: true, force: true })
    })

    const reader = child.stdout.getReader()
    const decoder = new TextDecoder()
    let line = ""
    while (!line.includes("\n")) {
      const { done, value } = await reader.read()
      if (done) throw new Error("Core exited before printing ready line.")
      line += decoder.decode(value, { stream: true })
    }
    void reader.cancel().catch(() => undefined)
    const ready = JSON.parse(line.split("\n")[0]!) as CoreReady

    const client = await ReferenceWireClient.connect(ready.socket)
    cleanups.push(() => client.close())
    await client.waitFor(() => client.settings !== undefined, 10_000, "settings handshake")

    client.send({ type: "agents.get" })
    await client.waitFor(
      () => client.agents.size >= 3 && [...client.agents.values()].every((agent) => agent.state !== "checking"),
      30_000,
      "agent inspection",
    )

    const readyAgents = [...client.agents.values()].filter((agent) => agent.state === "ready").map((agent) => agent.id)
    expect(readyAgents.length).toBeGreaterThan(0)

    const tabs: TabInfo[] = readyAgents.map((agent: AgentId) => ({
      id: `canary-${agent}`,
      title: `Canary ${agent}`,
      project: repo,
      terminals: [],
      agent,
      model: "default",
      permissionMode: "default",
    }))
    client.send({ type: "tabs.save", tabs, active: tabs[0]!.id })

    for (const tab of tabs) {
      client.send({ type: "session.send", tabId: tab.id, text: "Reply with exactly OK" })
      await client.waitFor(() => {
        const view = client.tab(tab.id)
        return !view.busy && view.items.some((item): item is Extract<ThreadItem, { type: "result" }> => item.type === "result" && !item.isError)
      }, 60_000, `${tab.agent} canary turn`)
      client.assertConsistent(tab.id)
    }
  },
  180_000,
)
