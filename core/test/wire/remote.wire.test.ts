import { afterEach, describe, expect, test } from "bun:test"
import { encodePtyInput, type ClientMessage, type CoreMessage, type DevicesState, type TabInfo, type ThreadItem } from "@comet/protocol"
import type { ReferenceWireClient } from "./client"
import { startWireWorld, type WireTestWorld } from "./harness"
import { connectRemote, generateRemoteKeypair, openRawRemote, pairRemote, RemoteRejectError } from "./remote-client"

let world: WireTestWorld | undefined

afterEach(async () => {
  await world?.stop()
  world = undefined
})

const tab = (overrides: Partial<TabInfo> & Pick<TabInfo, "id" | "project">): TabInfo => ({
  title: "New session",
  terminals: [],
  agent: "codex",
  model: "default",
  permissionMode: "default",
  ...overrides,
})

async function enableRemote(local: ReferenceWireClient): Promise<DevicesState> {
  local.send({ type: "devices.toggle", enabled: true })
  return local.waitFor(() => (local.devicesState?.enabled && local.devicesState.listening ? local.devicesState : undefined), 5_000, "remote enabled")
}

async function pairThroughMac(local: ReferenceWireClient, name = "Test Phone") {
  const state = await enableRemote(local)
  local.send({ type: "devices.pair.start" })
  const withCode = await local.waitFor(() => (local.devicesState?.pairing ? local.devicesState : undefined), 5_000, "pairing window")
  const pairing = withCode.pairing!
  let clientConfirm = ""
  const url = `ws://127.0.0.1:${state.port}`

  const pairingPromise = pairRemote(url, {
    pairingCode: pairing.code,
    name,
    onPending: ({ confirmCode }) => { clientConfirm = confirmCode },
  })
  // Ensure unhandled errors don't leak between tests if an earlier assertion throws.
  pairingPromise.catch(() => undefined)

  const withPending = await local.waitFor(
    () => (local.devicesState?.pairing?.pending && clientConfirm ? local.devicesState : undefined),
    5_000,
    "pending pairing request on both Mac and remote client",
  )
  const pending = withPending.pairing!.pending!
  expect(clientConfirm).toBe(pending.confirmCode)

  local.send({ type: "devices.pair.approve", id: pending.id })
  const paired = await pairingPromise
  return { ...paired, url }
}

describe("Phase 1 remote bridge black-box suite", () => {
  test("1. Remote access is off by default and nothing listens until enabled", async () => {
    world = await startWireWorld(undefined, { extraEnv: { COMET_REMOTE_BIND: "127.0.0.1", COMET_REMOTE_PORT: "0" } })
    const local = await world.connect()
    const reply = await local.request<Extract<CoreMessage, { type: "devices.state" }>>({ type: "devices.get" })
    expect(reply.state.enabled).toBe(false)
    expect(reply.state.listening).toBe(false)
    expect(reply.state.addresses).toEqual([])
  }, 15_000)

  test("2. Pairs with matching confirmation code and runs an agent thread including permission answer", async () => {
    world = await startWireWorld(undefined, { extraEnv: { COMET_REMOTE_BIND: "127.0.0.1", COMET_REMOTE_PORT: "0" } })
    const local = await world.connect()
    const { client: remote } = await pairThroughMac(local, "iPhone 17")

    remote.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })
    remote.send({ type: "session.send", tabId: "t1", text: "[ask-permission]" })

    const permItem = await remote.waitFor(() => {
      const items = remote.tab("t1").items
      return items.find((i): i is Extract<ThreadItem, { type: "permission" }> => i.type === "permission" && !i.answered)
    }, 8_000, "permission prompt on remote client")

    remote.send({ type: "permission.answer", tabId: "t1", requestId: permItem.requestId, answer: "allow" })
    await remote.waitFor(() => {
      const view = remote.tab("t1")
      return !view.busy && view.items.some((i) => i.type === "text" && i.done)
    }, 8_000, "remote turn completion after permission")
    remote.close()
  }, 20_000)

  test("3. Unapproved device, closed pairing window, and wrong pairing code are rejected before core", async () => {
    world = await startWireWorld(undefined, { extraEnv: { COMET_REMOTE_BIND: "127.0.0.1", COMET_REMOTE_PORT: "0" } })
    const local = await world.connect()
    const state = await enableRemote(local)
    const url = `ws://127.0.0.1:${state.port}`
    const bogusKeys = generateRemoteKeypair()

    await expect(connectRemote(url, { deviceId: "unknown-id", keypair: bogusKeys })).rejects.toThrow(RemoteRejectError)
    // Closed pairing window -> rejected with no prompt on Mac.
    await expect(pairRemote(url, { pairingCode: "AAAA-BBBB", name: "Rogue" })).rejects.toThrow(RemoteRejectError)
    expect(local.devicesState?.pairing).toBeUndefined()

    // Open pairing window, send wrong code -> rejected and no pending request appears.
    local.send({ type: "devices.pair.start" })
    await local.waitFor(() => local.devicesState?.pairing, 5_000, "pairing window open")
    let rejectedCode: number | undefined
    try {
      await pairRemote(url, { pairingCode: "ZZZZ-ZZZZ", name: "Wrong Code" })
    } catch (error) {
      if (error instanceof RemoteRejectError) rejectedCode = error.closeCode
    }
    expect(rejectedCode).toBe(4003)
    expect(local.devicesState?.pairing?.pending).toBeUndefined()
  }, 15_000)

  test("4. Enforces local-only privilege boundary for approved remote devices", async () => {
    world = await startWireWorld(undefined, { extraEnv: { COMET_REMOTE_BIND: "127.0.0.1", COMET_REMOTE_PORT: "0" } })
    const local = await world.connect()
    const { client: remote } = await pairThroughMac(local)

    const forbidden: Record<string, unknown>[] = [
      { type: "devices.get" },
      { type: "devices.toggle", enabled: false },
      { type: "devices.pair.start" },
      { type: "devices.remove", id: "x" },
      { type: "core.stop" },
      { type: "file.open", project: world.repoDir, path: "README.md" },
      { type: "launch.consume", id: "1", dir: world.repoDir },
    ]
    for (const msg of forbidden) {
      await expect(remote.request(msg)).rejects.toThrow("Only the Mac running Comet can do that.")
    }
    remote.close()
  }, 15_000)

  test("5. Removing a device ends its live session immediately and blocks reconnect", async () => {
    world = await startWireWorld(undefined, { extraEnv: { COMET_REMOTE_BIND: "127.0.0.1", COMET_REMOTE_PORT: "0" } })
    const local = await world.connect()
    const { client: remote, deviceId, keypair, url } = await pairThroughMac(local)

    local.send({ type: "devices.remove", id: deviceId })
    await remote.waitFor(() => remote.closed, 5_000, "remote closed on removal")
    expect(remote.closeCode).toBe(4003)

    let reconnectCode: number | undefined
    try {
      await connectRemote(url, { deviceId, keypair })
    } catch (error) {
      if (error instanceof RemoteRejectError) reconnectCode = error.closeCode
    }
    expect(reconnectCode).toBe(4003)
  }, 15_000)

  test("6. Approved devices reconnect across core restarts without pairing again", async () => {
    world = await startWireWorld(undefined, { extraEnv: { COMET_REMOTE_BIND: "127.0.0.1", COMET_REMOTE_PORT: "0" } })
    const local1 = await world.connect()
    const { client: remote1, deviceId, keypair } = await pairThroughMac(local1)
    remote1.send({ type: "tabs.save", tabs: [tab({ id: "t-persist", project: world.repoDir })], active: "t-persist" })
    await local1.waitFor(() => local1.tabs.some((t) => t.id === "t-persist"), 5_000, "tab mirrored before restart")
    remote1.close()

    await world.restart()
    const local2 = await world.connect()
    const afterRestart = await local2.request<Extract<CoreMessage, { type: "devices.state" }>>({ type: "devices.get" })
    expect(afterRestart.state.enabled).toBe(true)
    expect(afterRestart.state.listening).toBe(true)

    const remote2 = await connectRemote(`ws://127.0.0.1:${afterRestart.state.port}`, { deviceId, keypair })
    await remote2.greeted()
    expect(remote2.tabs.some((t) => t.id === "t-persist")).toBe(true)
    const texts = await remote2.runTurn("t-persist", "Reply cleanly")
    expect(texts.some((t) => t.text.includes("Reply: Reply cleanly"))).toBe(true)
    remote2.close()
  }, 20_000)

  test("7. Terminal bytes go only to clients that opened that terminal", async () => {
    world = await startWireWorld(undefined, { extraEnv: { COMET_REMOTE_BIND: "127.0.0.1", COMET_REMOTE_PORT: "0" } })
    const local = await world.connect()
    const { client: remote } = await pairThroughMac(local)

    const termTab = tab({ id: "t-pty", project: world.repoDir, terminals: [{ id: "term-local", title: "sh" }] })
    local.send({ type: "tabs.save", tabs: [termTab], active: "t-pty" })
    await remote.waitFor(() => remote.tabs.some((t) => t.id === "t-pty"), 5_000, "terminal tab mirrored")

    local.send({ type: "terminal.open", id: "term-local", cols: 80, rows: 24 })
    local.sendBinary(encodePtyInput("term-local", "echo remote-should-not-see-this\r"))
    await local.waitFor(() => (local.ptyOutput.get("term-local") ?? "").includes("remote-should-not-see-this"), 5_000, "local terminal output")
    expect(remote.ptyOutput.size).toBe(0)
    remote.close()
  }, 15_000)

  test("8. Turning off remote access closes live remote clients and stops the listener", async () => {
    world = await startWireWorld(undefined, { extraEnv: { COMET_REMOTE_BIND: "127.0.0.1", COMET_REMOTE_PORT: "0" } })
    const local = await world.connect()
    const { client: remote, url } = await pairThroughMac(local)

    local.send({ type: "devices.toggle", enabled: false })
    await remote.waitFor(() => remote.closed, 5_000, "remote closed on toggle off")
    expect(remote.closeCode).toBe(4003)
    const offState = await local.waitFor(() => (local.devicesState && !local.devicesState.enabled ? local.devicesState : undefined), 5_000, "disabled state")
    expect(offState.listening).toBe(false)
    expect(offState.addresses).toEqual([])

    await expect(openRawRemote(url)).rejects.toThrow()
  }, 15_000)
})
