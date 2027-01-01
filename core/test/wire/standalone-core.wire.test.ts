import { afterEach, describe, expect, test } from "bun:test"
import type { TabInfo, ThreadItem } from "@comet/protocol"
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { startWireWorld, type WireTestWorld } from "./harness"

let world: WireTestWorld | undefined

afterEach(async () => {
  await world?.stop()
  world = undefined
})

type Permission = Extract<ThreadItem, { type: "permission" }>
const openPermission = (items: readonly ThreadItem[]) => items.find((i): i is Permission => i.type === "permission" && !i.answered)

const tab: TabInfo = { id: "t1", title: "New session", project: "", terminals: [], agent: "codex", model: "default", permissionMode: "default" }

async function exitsWithin(world: WireTestWorld, ms: number) {
  return Promise.race([world.exited.then(() => true), Bun.sleep(ms).then(() => false)])
}

describe("wire: standalone core", () => {
  test("listens on an owner-only socket and reports its status to each client", async () => {
    world = await startWireWorld()
    expect(statSync(world.socket).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(world.socket)).mode & 0o777).toBe(0o700)

    const first = await world.connect()
    const status = await first.waitFor(() => first.coreStatus, 8000, "core.status")
    expect(status).toMatchObject({ pid: world.pid, activeTurns: 0, clients: 1, draining: false })
    expect(await Bun.file(`${world.socket}.json`).json()).toMatchObject({ pid: world.pid, version: status.version })
    expect(status.version).toBe(first.welcome!.coreVersion)

    const second = await world.connect()
    await first.waitFor(() => first.coreStatus?.clients === 2, 8000, "two clients")
    second.close()
    await first.waitFor(() => first.coreStatus?.clients === 1, 8000, "back to one client")
  })

  test("core.stop whenIdle drains a running turn, then stops and removes its socket", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 8000, "settings")
    client.send({ type: "tabs.save", tabs: [{ ...tab, project: world.repoDir }], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: "[ask-permission]" })
    const asked = await client.waitFor(() => client.tab("t1").busy && openPermission(client.tab("t1").items), 8000, "permission prompt")
    await client.waitFor(() => client.coreStatus?.activeTurns === 1, 8000, "one active turn")

    client.send({ type: "core.stop", whenIdle: true })
    await client.waitFor(() => client.coreStatus?.draining, 8000, "draining")
    expect(await exitsWithin(world, 300)).toBe(false)
    expect(existsSync(world.socket)).toBe(true)
    expect(client.closed).toBe(false)

    client.send({ type: "permission.answer", tabId: "t1", requestId: asked.requestId, answer: "allow" })
    await client.waitFor(() => client.tab("t1").items.some((i) => i.type === "text" && i.done && i.text.includes("Decision: accept")), 8000, "turn completes")
    expect(await exitsWithin(world, 5000)).toBe(true)
    expect(await world.exited).toBe(0)
    expect(existsSync(world.socket)).toBe(false)
    expect(existsSync(`${world.socket}.json`)).toBe(false)
  }, 20_000)

  test("core.stop while idle stops the core and removes its socket", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.coreStatus, 8000, "core.status")
    client.send({ type: "core.stop" })
    expect(await exitsWithin(world, 3000)).toBe(true)
    expect(await world.exited).toBe(0)
    expect(existsSync(world.socket)).toBe(false)
    expect(existsSync(`${world.socket}.json`)).toBe(false)
  })

  test("a drained core that must restart exits with a failure, so launchd starts the new one, unless the user asked for a stop", async () => {
    for (const { before, stop, code } of [{ before: false, stop: false, code: 75 }, { before: false, stop: true, code: 0 }, { before: true, stop: false, code: 0 }]) {
      world = await startWireWorld()
      const client = await world.connect()
      await client.waitFor(() => client.settings !== undefined, 8000, "settings")
      client.send({ type: "tabs.save", tabs: [{ ...tab, project: world.repoDir }], active: "t1" })
      client.send({ type: "session.send", tabId: "t1", text: "[ask-permission]" })
      const asked = await client.waitFor(() => client.tab("t1").busy && openPermission(client.tab("t1").items), 8000, "permission prompt")
      if (before) client.send({ type: "core.stop", whenIdle: true })
      client.send({ type: "core.stop", whenIdle: true, restart: true })
      await client.waitFor(() => client.coreStatus?.draining, 8000, "draining")
      client.send(stop ? { type: "core.stop" } : { type: "permission.answer", tabId: "t1", requestId: asked.requestId, answer: "allow" })
      expect(await exitsWithin(world, 8000)).toBe(true)
      expect(await world.exited).toBe(code)
      expect(existsSync(world.socket)).toBe(false)
      await world.stop()
    }
  }, 40_000)

  test("core.stop tears down in-flight detached execOutput commands and their grandchildren", async () => {
    world = await startWireWorld()
    const parentPidFile = join(world.home, "npx.pid")
    const grandchildPidFile = join(world.home, "grandchild.pid")
    const fakeNpx = `#!/bin/sh
echo $$ > "${parentPidFile}"
sh -c 'trap "" TERM; echo $$ > "${grandchildPidFile}"; sleep 60' &
child=$!
trap 'exit 0' TERM
wait $child
`
    writeFileSync(join(world.home, "npx"), fakeNpx)
    chmodSync(join(world.home, "npx"), 0o755)
    writeFileSync(join(world.home, ".profile"), `export PATH="${world.home}:$PATH"\n`)
    rmSync(join(world.cometHome, "shell-environment.json"), { force: true })
    await world.restart()

    const client = await world.connect()
    await client.waitFor(() => client.coreStatus, 8000, "core.status")
    client.send({ type: "skill.add", source: "owner/repo", reqId: "add-1" })
    const alive = (pid: number) => {
      try { process.kill(pid, 0); return true } catch { return false }
    }
    const deadline = Date.now() + 8000
    while ((!existsSync(parentPidFile) || !existsSync(grandchildPidFile)) && Date.now() < deadline) await Bun.sleep(20)
    expect(existsSync(parentPidFile) && existsSync(grandchildPidFile)).toBe(true)
    const parentPid = Number(readFileSync(parentPidFile, "utf8").trim())
    const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim())
    expect(parentPid).toBeGreaterThan(0)
    expect(grandchildPid).toBeGreaterThan(0)
    expect(alive(parentPid)).toBe(true)
    expect(alive(grandchildPid)).toBe(true)

    client.send({ type: "core.stop" })
    expect(await exitsWithin(world, 3000)).toBe(true)
    expect(await world.exited).toBe(0)
    expect(existsSync(world.socket)).toBe(false)
    const goneBy = Date.now() + 3000
    while ((alive(parentPid) || alive(grandchildPid)) && Date.now() < goneBy) await Bun.sleep(20)
    expect(alive(parentPid)).toBe(false)
    expect(alive(grandchildPid)).toBe(false)
  }, 20_000)
})
