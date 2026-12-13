import { afterEach, describe, expect, test } from "bun:test"
import { encodePtyInput, type ClientMessage, type CoreMessage, type DevicesState, type TabInfo, type ThreadItem } from "@comet/protocol"
import type { ReferenceWireClient } from "./client"
import { startWireWorld, type WireTestWorld } from "./harness"
import { connectRemote, formatRemoteWsUrl, generateRemoteKeypair, openRawRemote, pairRemote, parsePairingUri, RemoteRejectError } from "./remote-client"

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

  test("9. Pairing decline, cancel, one-time code invalidation, custom approval name, and rename persistence", async () => {
    world = await startWireWorld(undefined, { extraEnv: { COMET_REMOTE_BIND: "127.0.0.1", COMET_REMOTE_PORT: "0" } })
    const local = await world.connect()
    const state = await enableRemote(local)
    const url = `ws://127.0.0.1:${state.port}`

    // Open one pairing window and verify declining keeps the window open for another device.
    local.send({ type: "devices.pair.start" })
    const windowState = await local.waitFor(() => (local.devicesState?.pairing ? local.devicesState : undefined), 5_000, "pairing window")
    const code = windowState.pairing!.code

    const firstAttempt = pairRemote(url, { pairingCode: code, name: "Declined Device" })
    firstAttempt.catch(() => undefined)
    const firstPending = await local.waitFor(() => local.devicesState?.pairing?.pending, 5_000, "first pending request")
    local.send({ type: "devices.pair.decline", id: firstPending.id })
    await expect(firstAttempt).rejects.toMatchObject({ closeCode: 4003 })
    await local.waitFor(
      () => (local.devicesState?.pairing && !local.devicesState.pairing.pending ? local.devicesState.pairing : undefined),
      5_000,
      "pairing window remains open after decline",
    )

    // Cancelling the window rejects any waiting pending request and closes the pairing window.
    const secondAttempt = pairRemote(url, { pairingCode: code, name: "Cancelled Device" })
    secondAttempt.catch(() => undefined)
    await local.waitFor(() => local.devicesState?.pairing?.pending, 5_000, "second pending request")
    local.send({ type: "devices.pair.cancel" })
    await expect(secondAttempt).rejects.toMatchObject({ closeCode: 4003 })
    await local.waitFor(() => (local.devicesState && !local.devicesState.pairing ? true : undefined), 5_000, "pairing window cancelled")

    // Approve with a custom device name, then confirm the same code cannot be reused.
    local.send({ type: "devices.pair.start" })
    const freshWindow = await local.waitFor(() => (local.devicesState?.pairing ? local.devicesState : undefined), 5_000, "second pairing window")
    const freshCode = freshWindow.pairing!.code
    const thirdAttempt = pairRemote(url, { pairingCode: freshCode, name: "Phone Default Name" })
    thirdAttempt.catch(() => undefined)
    const thirdPending = await local.waitFor(() => local.devicesState?.pairing?.pending, 5_000, "third pending request")
    local.send({ type: "devices.pair.approve", id: thirdPending.id, name: "Travel Phone" })
    const paired = await thirdAttempt
    expect(local.devicesState?.pairing).toBeUndefined()
    expect(local.devicesState?.devices.find((d) => d.id === paired.deviceId)?.name).toBe("Travel Phone")
    paired.client.close()

    await expect(pairRemote(url, { pairingCode: freshCode, name: "Code Reuser" })).rejects.toMatchObject({ closeCode: 4003 })

    // Renaming persists across core restarts.
    local.send({ type: "devices.rename", id: paired.deviceId, name: "Primary Phone" })
    await local.waitFor(
      () => (local.devicesState?.devices.find((d) => d.id === paired.deviceId)?.name === "Primary Phone" ? true : undefined),
      5_000,
      "device renamed",
    )
    local.close()

    await world.restart()
    const afterRestart = await world.connect()
    const reloaded = await afterRestart.request<Extract<CoreMessage, { type: "devices.state" }>>({ type: "devices.get" })
    expect(reloaded.state.devices.find((d) => d.id === paired.deviceId)?.name).toBe("Primary Phone")
    afterRestart.close()
  }, 25_000)

  test("10. Two remote devices collaborate live, isolate terminals, and survive independent revocation", async () => {
    world = await startWireWorld(undefined, { extraEnv: { COMET_REMOTE_BIND: "127.0.0.1", COMET_REMOTE_PORT: "0" } })
    const local = await world.connect()
    const phoneA = await pairThroughMac(local, "Phone A")
    const ipadB = await pairThroughMac(local, "iPad B")

    const sharedTab = tab({ id: "t-collab", project: world.repoDir, terminals: [{ id: "term-collab", title: "sh" }] })
    phoneA.client.send({ type: "tabs.save", tabs: [sharedTab], active: "t-collab" })
    await Promise.all([
      local.waitFor(() => local.tabs.some((t) => t.id === "t-collab"), 5_000, "local sees shared tab"),
      ipadB.client.waitFor(() => ipadB.client.tabs.some((t) => t.id === "t-collab"), 5_000, "iPad B sees shared tab"),
    ])

    // Phone A runs a turn and iPad B observes the reply; iPad B opens the terminal while Phone A gets zero PTY frames.
    const replyA = await phoneA.client.runTurn("t-collab", "Multi client prompt")
    expect(replyA.some((t) => t.text.includes("Reply: Multi client prompt"))).toBe(true)
    await ipadB.client.waitFor(
      () => ipadB.client.tab("t-collab").items.some((i) => i.type === "text" && i.done && i.text.includes("Reply: Multi client prompt")),
      5_000,
      "iPad B receives assistant reply",
    )

    ipadB.client.send({ type: "terminal.open", id: "term-collab", cols: 80, rows: 24 })
    ipadB.client.sendBinary(encodePtyInput("term-collab", "echo isolated-to-ipad\r"))
    await ipadB.client.waitFor(
      () => (ipadB.client.ptyOutput.get("term-collab") ?? "").includes("isolated-to-ipad"),
      5_000,
      "iPad B receives PTY output",
    )
    expect(phoneA.client.ptyOutput.size).toBe(0)

    // Revoking Phone A disconnects only Phone A; iPad B remains healthy and can drive the thread.
    local.send({ type: "devices.remove", id: phoneA.deviceId })
    await phoneA.client.waitFor(() => phoneA.client.closed, 5_000, "Phone A disconnected")
    expect(phoneA.client.closeCode).toBe(4003)
    await expect(connectRemote(phoneA.url, { deviceId: phoneA.deviceId, keypair: phoneA.keypair })).rejects.toMatchObject({ closeCode: 4003 })

    expect(ipadB.client.closed).toBe(false)
    const replyB = await ipadB.client.runTurn("t-collab", "After Phone A removed")
    expect(replyB.some((t) => t.text.includes("Reply: After Phone A removed"))).toBe(true)
    ipadB.client.close()
    local.close()
  }, 25_000)

  test("11. Remote policy refuses all local-only ops, silently ignores layout metrics, and permits fs queries", async () => {
    world = await startWireWorld(undefined, { extraEnv: { COMET_REMOTE_BIND: "127.0.0.1", COMET_REMOTE_PORT: "0" } })
    const local = await world.connect()
    const { client: remote } = await pairThroughMac(local, "Policy Checker")

    const localOnly: Record<string, unknown>[] = [
      { type: "devices.awake", stayAwakePluggedIn: true },
      { type: "devices.pair.cancel" },
      { type: "devices.pair.approve", id: "p1" },
      { type: "devices.pair.decline", id: "p1" },
      { type: "devices.rename", id: "d1", name: "Hacked" },
      { type: "agent.signIn", agent: "codex" },
    ]
    for (const msg of localOnly) {
      await expect(remote.request(msg)).rejects.toThrow("Only the Mac running Comet can do that.")
    }
    await expect(remote.request({ type: "mcp.server.signIn", name: "linear" })).rejects.toThrow(
      "Only the Mac running Comet can open a local browser sign-in.",
    )

    // Silently ignored UI-local messages must neither error nor drop the session.
    remote.send({ type: "widths.save", widths: { sidebar: 280 } })
    remote.send({
      type: "terminal.host",
      colors: { foreground: "#ffffff", background: "#000000", palette: Array.from({ length: 16 }, () => "#222222") },
      cell: { width: 9, height: 18 },
      dark: false,
    })

    // Remote client can still execute normal workspace requests afterwards.
    const check = await remote.request<Extract<CoreMessage, { type: "file.checked" }>>({
      type: "file.check",
      project: world.repoDir,
      path: "README.md",
    })
    expect(typeof check.exists).toBe("boolean")
    expect(remote.closed).toBe(false)
    remote.close()
    local.close()
  }, 20_000)

  test("12. Core restart closes attached remote clients with 1001 Going Away instead of 4003", async () => {
    world = await startWireWorld(undefined, { extraEnv: { COMET_REMOTE_BIND: "127.0.0.1", COMET_REMOTE_PORT: "0" } })
    const local = await world.connect()
    const { client: remote, deviceId, keypair } = await pairThroughMac(local, "Restart Watcher")
    local.close()

    await world.restart()
    await remote.waitFor(() => remote.closed, 5_000, "remote client closed on restart")
    expect(remote.closeCode).toBe(1001)

    const localAfter = await world.connect()
    const stateAfter = await localAfter.request<Extract<CoreMessage, { type: "devices.state" }>>({ type: "devices.get" })
    const reconnected = await connectRemote(`ws://127.0.0.1:${stateAfter.state.port}`, { deviceId, keypair })
    await reconnected.greeted()
    expect(reconnected.closed).toBe(false)
    reconnected.close()
    localAfter.close()
  }, 20_000)

  test("13. Pairing URI & QR payload round-trip cleanly and stayAwakePluggedIn persists across restarts", async () => {
    world = await startWireWorld(undefined, { extraEnv: { COMET_REMOTE_BIND: "127.0.0.1", COMET_REMOTE_PORT: "0" } })
    const local = await world.connect()
    await enableRemote(local)
    local.send({ type: "devices.awake", stayAwakePluggedIn: true })
    local.send({ type: "devices.pair.start" })
    const state = await local.waitFor(
      () => (local.devicesState?.stayAwakePluggedIn && local.devicesState.pairing ? local.devicesState : undefined),
      5_000,
      "pairing URI & QR populated",
    )

    const pairing = state.pairing!
    expect(pairing.qr.size).toBeGreaterThanOrEqual(21)
    expect(pairing.qr.modules).toHaveLength(pairing.qr.size * pairing.qr.size)
    const parsed = parsePairingUri(pairing.uri)
    expect(parsed.code).toBe(pairing.code)
    expect(parsed.port).toBe(state.port)
    expect(formatRemoteWsUrl("fd7a:115c:a1e0::1", 7420)).toBe("ws://[fd7a:115c:a1e0::1]:7420")
    expect(formatRemoteWsUrl("[fd7a:115c:a1e0::1]", 7420)).toBe("ws://[fd7a:115c:a1e0::1]:7420")
    expect(formatRemoteWsUrl("100.88.1.9", 7420)).toBe("ws://100.88.1.9:7420")
    expect(formatRemoteWsUrl("mac.tailnet.ts.net", 7420)).toBe("ws://mac.tailnet.ts.net:7420")

    const pairingPromise = pairRemote(formatRemoteWsUrl((parsed.ip ?? parsed.host)!, parsed.port), {
      pairingCode: parsed.code,
      name: "QR Scanned Phone",
    })
    pairingPromise.catch(() => undefined)
    const pending = await local.waitFor(() => local.devicesState?.pairing?.pending, 5_000, "pending from parsed URI")
    local.send({ type: "devices.pair.approve", id: pending.id })
    const paired = await pairingPromise
    paired.client.close()
    local.close()

    await world.restart()
    const local2 = await world.connect()
    const restarted = await local2.request<Extract<CoreMessage, { type: "devices.state" }>>({ type: "devices.get" })
    expect(restarted.state.stayAwakePluggedIn).toBe(true)
    expect(restarted.state.devices.some((d) => d.id === paired.deviceId)).toBe(true)
    local2.close()
  }, 20_000)
})
