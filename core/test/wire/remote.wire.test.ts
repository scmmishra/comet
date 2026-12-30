import { afterEach, describe, expect, test } from "bun:test"
import { encodePtyInput, HISTORY_ON_REQUEST, type CoreMessage, type DevicesState, type TabInfo, type ThreadItem } from "@comet/protocol"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { ReferenceWireClient } from "./client"
import { startWireWorld, type WireTestWorld } from "./harness"
import { connectRemote, formatRemoteWsUrl, generateRemoteKeypair, openRawRemote, pairRemote, parsePairingUri, RemoteRejectError } from "./remote-client"

let world: WireTestWorld | undefined
afterEach(async () => { await world?.stop(); world = undefined })

const tab = (overrides: Partial<TabInfo> & Pick<TabInfo, "id" | "project">): TabInfo => ({
  title: "New session", terminals: [], agent: "codex", model: "default", permissionMode: "default", ...overrides,
})

async function startRemoteWorld(more: Record<string, string> = {}) {
  world = await startWireWorld(undefined, { extraEnv: { COMET_REMOTE_BIND: "127.0.0.1", COMET_REMOTE_PORT: "0", ...more } })
  return { world, local: await world.connect() }
}

const waitDevices = <T>(local: ReferenceWireClient, pred: (s: DevicesState) => T | undefined, label: string) =>
  local.waitFor(() => (local.devicesState ? pred(local.devicesState) : undefined), 5_000, label)

async function enableRemote(local: ReferenceWireClient) {
  local.send({ type: "devices.toggle", enabled: true })
  return waitDevices(local, (s) => (s.enabled && s.listening ? s : undefined), "remote enabled")
}

async function openPairing(local: ReferenceWireClient) {
  local.send({ type: "devices.pair.start" })
  return waitDevices(local, (s) => s.pairing, "pairing window")
}

async function startPendingPair(local: ReferenceWireClient, url: string, pairingCode: string, name: string, onConfirm?: (a: string, b: string) => void) {
  let clientConfirm = ""
  const promise = pairRemote(url, { pairingCode, name, onPending: ({ confirmCode }) => { clientConfirm = confirmCode } })
  promise.catch(() => undefined)
  const pending = await waitDevices(local, (s) => (s.pairing?.pending && clientConfirm ? s.pairing.pending : undefined), "pending pairing")
  onConfirm?.(clientConfirm, pending.confirmCode)
  return { promise, pending }
}

async function pairThroughMac(local: ReferenceWireClient, name = "Test Phone") {
  const url = `ws://127.0.0.1:${(await enableRemote(local)).port}`, pairing = await openPairing(local)
  const { promise, pending } = await startPendingPair(local, url, pairing.code, name, (c, s) => expect(c).toBe(s))
  local.send({ type: "devices.pair.approve", id: pending.id })
  return { ...(await promise), url }
}

describe("Phase 1 remote bridge black-box suite", () => {
  test("1. Remote access is off by default and nothing listens until enabled", async () => {
    const { local } = await startRemoteWorld()
    const reply = await local.request<Extract<CoreMessage, { type: "devices.state" }>>({ type: "devices.get" })
    expect(reply.state.enabled).toBe(false); expect(reply.state.listening).toBe(false); expect(reply.state.addresses).toEqual([])
  }, 15_000)

  test("1b. A remote device hears of no release, since only the Mac can install one", async () => {
    const github = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ tag_name: "v999.0.0", draft: false, prerelease: false }) })
    try {
      const { local } = await startRemoteWorld({ COMET_RELEASE_URL: `http://127.0.0.1:${github.port}/latest` })
      await local.waitFor(() => local.coreStatus?.update, 8_000, "the update on the Mac")
      const { client: remote } = await pairThroughMac(local)
      expect(await remote.waitFor(() => remote.coreStatus, 8_000, "core.status")).not.toHaveProperty("update")
    } finally { github.stop(true) }
  }, 15_000)

  test("2. Pairs with matching confirmation code and runs an agent thread including permission answer", async () => {
    const { world: w, local } = await startRemoteWorld()
    const { client: remote } = await pairThroughMac(local, "iPhone 17")
    remote.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: w.repoDir })], active: "t1" })
    remote.send({ type: "session.send", tabId: "t1", text: "[ask-permission]" })

    const permItem = await remote.waitFor(() => remote.tab("t1").items.find((i): i is Extract<ThreadItem, { type: "permission" }> => i.type === "permission" && !i.answered), 8_000, "permission prompt on remote")
    remote.send({ type: "permission.answer", tabId: "t1", requestId: permItem.requestId, answer: "allow" })
    await remote.waitFor(() => { const v = remote.tab("t1"); return !v.busy && v.items.some((i) => i.type === "text" && i.done) }, 8_000, "remote turn completion after permission")
    remote.close()
  }, 20_000)

  test("3. Unapproved device, closed pairing window, and wrong pairing code are rejected before core", async () => {
    const { local } = await startRemoteWorld()
    const url = `ws://127.0.0.1:${(await enableRemote(local)).port}`
    await expect(connectRemote(url, { deviceId: "unknown-id", keypair: generateRemoteKeypair() })).rejects.toThrow(RemoteRejectError)
    await expect(pairRemote(url, { pairingCode: "AAAA-BBBB", name: "Rogue" })).rejects.toThrow(RemoteRejectError)
    expect(local.devicesState?.pairing).toBeUndefined()

    await openPairing(local)
    await expect(pairRemote(url, { pairingCode: "ZZZZ-ZZZZ", name: "Wrong Code" })).rejects.toMatchObject({ closeCode: 4003 })
    expect(local.devicesState?.pairing?.pending).toBeUndefined()
  }, 15_000)

  test("4. Enforces local-only privilege boundary for approved remote devices", async () => {
    const { world: w, local } = await startRemoteWorld()
    const { client: remote } = await pairThroughMac(local)
    for (const msg of [{ type: "devices.get" }, { type: "devices.toggle", enabled: false }, { type: "devices.pair.start" }, { type: "devices.remove", id: "x" }, { type: "core.stop" }, { type: "file.open", project: w.repoDir, path: "README.md" }, { type: "launch.consume", id: "1", dir: w.repoDir }]) {
      await expect(remote.request(msg)).rejects.toThrow("Only the Mac running Comet can do that.")
    }
    remote.close()
  }, 15_000)

  test("5. Removing a device ends its live session immediately and blocks reconnect", async () => {
    const { local } = await startRemoteWorld()
    const { client: remote, deviceId, keypair, url } = await pairThroughMac(local)
    local.send({ type: "devices.remove", id: deviceId })
    await remote.waitFor(() => remote.closed, 5_000, "remote closed on removal")
    expect(remote.closeCode).toBe(4003)
    await expect(connectRemote(url, { deviceId, keypair })).rejects.toMatchObject({ closeCode: 4003 })
  }, 15_000)

  test("6. Approved devices reconnect across core restarts without pairing again", async () => {
    const { world: w, local: local1 } = await startRemoteWorld()
    const { client: remote1, deviceId, keypair } = await pairThroughMac(local1)
    remote1.send({ type: "tabs.save", tabs: [tab({ id: "t-persist", project: w.repoDir })], active: "t-persist" })
    await local1.waitFor(() => local1.tabs.some((t) => t.id === "t-persist"), 5_000, "tab mirrored before restart")
    remote1.close()

    await w.restart()
    const afterRestart = await (await w.connect()).request<Extract<CoreMessage, { type: "devices.state" }>>({ type: "devices.get" })
    expect(afterRestart.state.enabled).toBe(true); expect(afterRestart.state.listening).toBe(true)

    const remote2 = await connectRemote(`ws://127.0.0.1:${afterRestart.state.port}`, { deviceId, keypair })
    await remote2.greeted(); expect(remote2.tabs.some((t) => t.id === "t-persist")).toBe(true)
    expect((await remote2.runTurn("t-persist", "Reply cleanly")).some((t) => t.text.includes("Reply: Reply cleanly"))).toBe(true)
    remote2.close()
  }, 20_000)

  test("7. Terminal bytes go only to clients that opened that terminal, and a remote device can read one and type into it without opening it", async () => {
    const { world: w, local } = await startRemoteWorld()
    const { client: remote } = await pairThroughMac(local)
    local.send({ type: "tabs.save", tabs: [tab({ id: "t-pty", project: w.repoDir, terminals: [{ id: "term-local", title: "sh" }] })], active: "t-pty" })
    await remote.waitFor(() => remote.tabs.some((t) => t.id === "t-pty"), 5_000, "terminal tab mirrored")
    local.send({ type: "terminal.open", id: "term-local", cols: 80, rows: 24 })
    local.sendBinary(encodePtyInput("term-local", "echo typed-on-the-mac\r"))
    await local.waitFor(() => (local.ptyOutput.get("term-local") ?? "").includes("typed-on-the-mac"), 5_000, "local terminal output")
    const read = () => remote.request<Extract<CoreMessage, { type: "terminal.screen" }>>({ type: "terminal.read", id: "term-local" })
    const shot = await read()
    expect(shot).toMatchObject({ cols: 80, rows: 24, running: true, text: expect.stringContaining("typed-on-the-mac") })
    remote.sendBinary(encodePtyInput("term-local", "echo phone-$((40+2))\r"))
    await local.waitFor(() => (local.ptyOutput.get("term-local") ?? "").includes("phone-42"), 5_000, "what the phone typed")
    expect(await read()).toMatchObject({ cols: 80, rows: 24, text: expect.stringContaining("phone-42") })
    expect(remote.ptyOutput.size).toBe(0); remote.close()
  }, 15_000)

  test("8. Turning off remote access closes live remote clients and stops the listener", async () => {
    const { local } = await startRemoteWorld()
    const { client: remote, url } = await pairThroughMac(local)
    local.send({ type: "devices.toggle", enabled: false })
    await remote.waitFor(() => remote.closed, 5_000, "remote closed on toggle off")
    expect(remote.closeCode).toBe(4003)
    const offState = await waitDevices(local, (s) => (!s.enabled ? s : undefined), "disabled state")
    expect(offState.listening).toBe(false); expect(offState.addresses).toEqual([])
    await expect(openRawRemote(url)).rejects.toThrow()
  }, 15_000)

  test("9. Pairing decline, cancel, one-time code invalidation, custom approval name, and rename persistence", async () => {
    const { world: w, local } = await startRemoteWorld()
    const url = `ws://127.0.0.1:${(await enableRemote(local)).port}`, code = (await openPairing(local)).code

    const d1 = await startPendingPair(local, url, code, "Declined Device")
    local.send({ type: "devices.pair.decline", id: d1.pending.id })
    await expect(d1.promise).rejects.toMatchObject({ closeCode: 4003 })
    await waitDevices(local, (s) => (s.pairing && !s.pairing.pending ? s.pairing : undefined), "pairing window stays open")

    const d2 = await startPendingPair(local, url, code, "Cancelled Device")
    local.send({ type: "devices.pair.cancel" })
    await expect(d2.promise).rejects.toMatchObject({ closeCode: 4003 })
    await waitDevices(local, (s) => (!s.pairing ? true : undefined), "pairing window cancelled")

    const freshCode = (await openPairing(local)).code
    const d3 = await startPendingPair(local, url, freshCode, "Phone Default Name")
    local.send({ type: "devices.pair.approve", id: d3.pending.id, name: "Travel Phone" })
    const paired = await d3.promise
    expect(local.devicesState?.pairing).toBeUndefined()
    expect(local.devicesState?.devices.find((d) => d.id === paired.deviceId)?.name).toBe("Travel Phone")
    paired.client.close()

    await expect(pairRemote(url, { pairingCode: freshCode, name: "Code Reuser" })).rejects.toMatchObject({ closeCode: 4003 })
    local.send({ type: "devices.rename", id: paired.deviceId, name: "Primary Phone" })
    await waitDevices(local, (s) => (s.devices.find((d) => d.id === paired.deviceId)?.name === "Primary Phone" ? true : undefined), "device renamed")
    local.close()

    await w.restart()
    const afterRestart = await w.connect()
    const reloaded = await afterRestart.request<Extract<CoreMessage, { type: "devices.state" }>>({ type: "devices.get" })
    expect(reloaded.state.devices.find((d) => d.id === paired.deviceId)?.name).toBe("Primary Phone")
    afterRestart.close()
  }, 25_000)

  test("10. Two remote devices collaborate live, isolate terminals, and survive independent revocation", async () => {
    const { world: w, local } = await startRemoteWorld()
    const phoneA = await pairThroughMac(local, "Phone A"), ipadB = await pairThroughMac(local, "iPad B")

    phoneA.client.send({ type: "tabs.save", tabs: [tab({ id: "t-collab", project: w.repoDir, terminals: [{ id: "term-collab", title: "sh" }] })], active: "t-collab" })
    await Promise.all([local.waitFor(() => local.tabs.some((t) => t.id === "t-collab"), 5_000, "local sees shared tab"), ipadB.client.waitFor(() => ipadB.client.tabs.some((t) => t.id === "t-collab"), 5_000, "iPad B sees shared tab")])

    expect((await phoneA.client.runTurn("t-collab", "Multi client prompt")).some((t) => t.text.includes("Reply: Multi client prompt"))).toBe(true)
    await ipadB.client.waitFor(() => ipadB.client.tab("t-collab").items.some((i) => i.type === "text" && i.done && i.text.includes("Reply: Multi client prompt")), 5_000, "iPad B receives assistant reply")

    ipadB.client.send({ type: "terminal.open", id: "term-collab", cols: 80, rows: 24 })
    ipadB.client.sendBinary(encodePtyInput("term-collab", "echo isolated-to-ipad\r"))
    await ipadB.client.waitFor(() => (ipadB.client.ptyOutput.get("term-collab") ?? "").includes("isolated-to-ipad"), 5_000, "iPad B receives PTY output")
    expect(phoneA.client.ptyOutput.size).toBe(0)

    local.send({ type: "devices.remove", id: phoneA.deviceId })
    await phoneA.client.waitFor(() => phoneA.client.closed, 5_000, "Phone A disconnected")
    expect(phoneA.client.closeCode).toBe(4003)
    await expect(connectRemote(phoneA.url, { deviceId: phoneA.deviceId, keypair: phoneA.keypair })).rejects.toMatchObject({ closeCode: 4003 })

    expect(ipadB.client.closed).toBe(false)
    expect((await ipadB.client.runTurn("t-collab", "After Phone A removed")).some((t) => t.text.includes("Reply: After Phone A removed"))).toBe(true)
    ipadB.client.close(); local.close()
  }, 25_000)

  test("11. Remote policy refuses all local-only ops, silently ignores the terminal host, and permits fs queries", async () => {
    const { world: w, local } = await startRemoteWorld()
    const { client: remote } = await pairThroughMac(local, "Policy Checker")

    for (const msg of [{ type: "devices.awake", stayAwakePluggedIn: true }, { type: "devices.pair.cancel" }, { type: "devices.pair.approve", id: "p1" }, { type: "devices.pair.decline", id: "p1" }, { type: "devices.rename", id: "d1", name: "Hacked" }, { type: "agent.signIn", agent: "codex" }]) {
      await expect(remote.request(msg)).rejects.toThrow("Only the Mac running Comet can do that.")
    }
    await expect(remote.request({ type: "mcp.server.signIn", name: "linear" })).rejects.toThrow("Only the Mac running Comet can open a local browser sign-in.")

    remote.send({ type: "terminal.host", colors: { foreground: "#ffffff", background: "#000000", palette: Array.from({ length: 16 }, () => "#222222") }, cell: { width: 9, height: 18 }, dark: false })
    const check = await remote.request<Extract<CoreMessage, { type: "file.checked" }>>({ type: "file.check", project: w.repoDir, path: "README.md" })
    expect(typeof check.exists).toBe("boolean"); expect(remote.closed).toBe(false)
    remote.close(); local.close()
  }, 20_000)

  test("12. Core restart closes attached remote clients with 1001 Going Away instead of 4003", async () => {
    const { world: w, local } = await startRemoteWorld()
    const { client: remote, deviceId, keypair } = await pairThroughMac(local, "Restart Watcher")
    local.close()

    await w.restart()
    await remote.waitFor(() => remote.closed, 5_000, "remote client closed on restart")
    expect(remote.closeCode).toBe(1001)

    const localAfter = await w.connect()
    const stateAfter = await localAfter.request<Extract<CoreMessage, { type: "devices.state" }>>({ type: "devices.get" })
    const reconnected = await connectRemote(`ws://127.0.0.1:${stateAfter.state.port}`, { deviceId, keypair })
    await reconnected.greeted(); expect(reconnected.closed).toBe(false)
    reconnected.close(); localAfter.close()
  }, 20_000)

  test("13. Pairing URI & QR payload round-trip cleanly and stayAwakePluggedIn persists across restarts", async () => {
    const { world: w, local } = await startRemoteWorld()
    await enableRemote(local)
    local.send({ type: "devices.awake", stayAwakePluggedIn: true })
    local.send({ type: "devices.pair.start" })
    const state = await waitDevices(local, (s) => (s.stayAwakePluggedIn && s.pairing ? s : undefined), "pairing URI & QR")

    const pairing = state.pairing!, parsed = parsePairingUri(pairing.uri)
    expect(pairing.qr.size).toBeGreaterThanOrEqual(21); expect(pairing.qr.modules).toHaveLength(pairing.qr.size * pairing.qr.size)
    expect(parsed.code).toBe(pairing.code); expect(parsed.port).toBe(state.port)
    for (const [h, expected] of [["fd7a:115c:a1e0::1", "ws://[fd7a:115c:a1e0::1]:7420"], ["[fd7a:115c:a1e0::1]", "ws://[fd7a:115c:a1e0::1]:7420"], ["100.88.1.9", "ws://100.88.1.9:7420"], ["mac.tailnet.ts.net", "ws://mac.tailnet.ts.net:7420"]] as const) {
      expect(formatRemoteWsUrl(h, 7420)).toBe(expected)
    }

    const { promise, pending } = await startPendingPair(local, formatRemoteWsUrl((parsed.ip ?? parsed.host)!, parsed.port), parsed.code, "QR Scanned Phone")
    local.send({ type: "devices.pair.approve", id: pending.id })
    const paired = await promise
    paired.client.close(); local.close()

    await w.restart()
    const local2 = await w.connect()
    const restarted = await local2.request<Extract<CoreMessage, { type: "devices.state" }>>({ type: "devices.get" })
    expect(restarted.state.stayAwakePluggedIn).toBe(true); expect(restarted.state.devices.some((d) => d.id === paired.deviceId)).toBe(true)
    local2.close()
  }, 20_000)

  test("14. A paired device registers itself for notifications, the Mac cannot, and no client sees the registration", async () => {
    const { world: w, local } = await startRemoteWorld()
    const { client: remote, deviceId } = await pairThroughMac(local)
    const push = { token: "0f".repeat(32), key: Buffer.alloc(32, 7).toString("base64"), finished: true, phone: true }
    const saved = () => JSON.parse(readFileSync(join(w.cometHome, "devices.json"), "utf8")).devices.find((d: { id: string }) => d.id === deviceId).push

    await expect(local.request({ type: "push.register", push })).rejects.toThrow("Only a paired device can register for notifications.")
    expect(saved()).toBeUndefined()
    await remote.request({ type: "push.register", push })
    expect(saved()).toEqual(push)
    await expect(remote.request({ type: "push.register", push: { ...push, key: "c2hvcnQ=" } })).rejects.toThrow(/^The notification registration is not valid\.$/)
    expect(saved()).toEqual(push)

    local.send({ type: "devices.rename", id: deviceId, name: "Renamed" })
    await waitDevices(local, (s) => s.devices.find((d) => d.name === "Renamed"), "device renamed")
    await local.request({ type: "devices.get" })
    const states = local.received.filter((m) => m.type === "devices.state")
    expect(states.length).toBeGreaterThan(1); expect(JSON.stringify(states)).not.toMatch(/"(token|key|push)"/)
    expect(JSON.stringify([local.received, remote.received])).not.toContain(push.key)

    await remote.request({ type: "push.register" })
    expect(saved()).toBeUndefined()
    remote.close()
  }, 15_000)

  test("15. A paired device gets a streamed reply in fewer, larger pieces than the Mac, and each character once, also when it connects in the middle", async () => {
    const { world: w, local } = await startRemoteWorld()
    const { client: phone, deviceId, keypair, url } = await pairThroughMac(local)
    local.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: w.repoDir })], active: "t1" })
    await phone.waitFor(() => phone.tabs.some((t) => t.id === "t1"), 5_000, "the tab on the phone")
    local.send({ type: "session.send", tabId: "t1", text: "[stream]" })
    await phone.waitFor(() => phone.tab("t1").items.some((i) => i.type === "text" && i.text.length > 0), 8_000, "the first text")
    const late = await connectRemote(url, { deviceId, keypair, hello: { features: [HISTORY_ON_REQUEST] } })
    late.send({ type: "thread.load", tabId: "t1", turns: 1 })

    const text = Array.from({ length: 100 }, (_, word) => `w${word} `).join("")
    // What a client had drawn when the whole text came, which hides a piece that was lost or came twice.
    const drawn = async (client: ReferenceWireClient) => {
      await client.waitFor(() => client.tab("t1").items.some((i) => i.type === "text" && i.done), 8_000, "the whole text")
      let shown = "", pieces = 0
      for (const m of client.received) {
        if (m.type === "session.history" && m.tabId === "t1") shown = m.items.flatMap((i) => (i.type === "text" ? [i.text] : [])).join("")
        if (m.type !== "session.event") continue
        if (m.event.kind === "text.delta") { shown += m.event.delta; pieces++ }
        if (m.event.kind === "item" && m.event.item.type === "text" && m.event.item.done) break
      }
      return { shown, pieces }
    }
    const [mac, held, joined] = [await drawn(local), await drawn(phone), await drawn(late)]
    expect([mac.shown, held.shown, joined.shown]).toEqual([text, text, text])
    expect(held.pieces).toBeLessThan(mac.pieces)
    phone.close(); late.close()
  }, 20_000)
})
