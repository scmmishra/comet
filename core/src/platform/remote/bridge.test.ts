import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import type { DevicesState, RemoteServerMessage, TailscaleStatus } from "@comet/protocol"
import { createHash, randomBytes } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { until } from "../../test-support"
import { deriveConfirmCode, DeviceStore, generateDeviceKeypair, signAuthChallenge, signPairChallenge, type DeviceKeypair } from "./auth"
import { RemoteBridge, type RemoteBridgeOptions } from "./bridge"

let tempDir: string
const bridges: RemoteBridge[] = []

beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), "comet-remote-bridge-")) })
afterEach(() => { while (bridges.length) bridges.pop()?.stop(); rmSync(tempDir, { recursive: true, force: true }) })

function setup(overrides: Partial<RemoteBridgeOptions> = {}) {
  const store = overrides.store ?? new DeviceStore(join(tempDir, `devices-${bridges.length}.json`))
  const authed: { ws: unknown; deviceId: string }[] = [], forwarded: string[] = [], states: DevicesState[] = []
  const bridge = new RemoteBridge({
    store, port: 0, ...(overrides.tailscale ? {} : { bindAddresses: ["127.0.0.1"] }),
    onAuthenticated: (ws, deviceId) => authed.push({ ws, deviceId }),
    onMessage: (_ws, raw) => forwarded.push(typeof raw === "string" ? raw : "<binary>"),
    onClose: () => {}, onStateChanged: (s) => states.push(s), ...overrides,
  })
  bridges.push(bridge); bridge.start()
  return { bridge, store, authed, forwarded, states }
}

async function openWs(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`), inbox: RemoteServerMessage[] = []
  let closeCode: number | undefined
  ws.onmessage = (e) => { inbox.push(JSON.parse(String(e.data)) as RemoteServerMessage) }
  ws.onclose = (e) => { closeCode = e.code }
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("WebSocket failed to open")) })
  const next = async (): Promise<RemoteServerMessage> => { await until(() => inbox.length > 0, 3000); return inbox.shift()! }
  const waitClose = async (): Promise<number> => { await until(() => closeCode !== undefined, 3000); return closeCode! }
  return { ws, next, waitClose }
}
type WsClient = Awaited<ReturnType<typeof openWs>>

async function sendPair(port: number, pairingCode: string, name: string, keys: DeviceKeypair, signCode = pairingCode) {
  const client = await openWs(port), ch = await client.next()
  if (ch.type !== "remote.challenge") throw new Error(`Expected remote.challenge, got ${ch.type}`)
  client.ws.send(JSON.stringify({ type: "remote.pair", pairingCode, name, publicKey: keys.publicKey, signature: signPairChallenge(keys.privateKey, ch.serverId, ch.nonce, signCode) }))
  return { client, ch }
}

async function sendAuth(port: number, deviceId: string, keys: DeviceKeypair, sendPub = keys.publicKey, signKey = keys.privateKey) {
  const client = await openWs(port), ch = await client.next()
  if (ch.type !== "remote.challenge") throw new Error(`Expected remote.challenge, got ${ch.type}`)
  client.ws.send(JSON.stringify({ type: "remote.auth", deviceId, publicKey: sendPub, signature: signAuthChallenge(signKey, ch.serverId, ch.nonce) }))
  return { client, ch }
}

async function authReady(port: number, deviceId: string, keys: DeviceKeypair) {
  const { client } = await sendAuth(port, deviceId, keys)
  expect((await client.next()).type).toBe("remote.ready")
  return client
}

async function pairPending(bridge: RemoteBridge, code: string, name: string, keys: DeviceKeypair) {
  const { client, ch } = await sendPair(bridge.listeningPort()!, code, name, keys)
  expect((await client.next()).type).toBe("remote.pair.pending")
  return { client, ch, id: bridge.state().pairing!.pending!.id }
}

async function expectRejected(client: WsClient, code = 4003, reason?: string) {
  expect(await client.next()).toMatchObject({ type: "remote.rejected", ...(reason ? { reason } : {}) })
  expect(await client.waitClose()).toBe(code)
}

async function openAuthedRawTcp(port: number, devId: string, keys: DeviceKeypair, authed: { ws: unknown }[]) {
  const sock = createConnection({ host: "127.0.0.1", port })
  let rawBuf = Buffer.alloc(0), closed = false
  sock.on("close", () => { closed = true })
  await new Promise<void>((resolve) => sock.once("connect", resolve))

  const wsKey = randomBytes(16).toString("base64")
  sock.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`)
  const expectedAccept = createHash("sha1").update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")
  const headerEnd = await new Promise<number>((resolve) => {
    const onData = (chunk: Buffer) => { rawBuf = Buffer.concat([rawBuf, chunk]); const idx = rawBuf.indexOf("\r\n\r\n"); if (idx >= 0) { sock.off("data", onData); resolve(idx) } }
    sock.on("data", onData)
  })
  expect(rawBuf.subarray(0, headerEnd).toString()).toContain(expectedAccept)
  let frameBuf: Buffer = rawBuf.subarray(headerEnd + 4)
  if (frameBuf.length === 0) frameBuf = await new Promise<Buffer>((resolve) => sock.once("data", resolve))
  const len = frameBuf[1]! & 0x7f
  const ch = JSON.parse(frameBuf.subarray(len === 126 ? 4 : 2, (len === 126 ? 4 : 2) + (len === 126 ? frameBuf.readUInt16BE(2) : len)).toString()) as Extract<RemoteServerMessage, { type: "remote.challenge" }>

  const payload = Buffer.from(JSON.stringify({ type: "remote.auth", deviceId: devId, publicKey: keys.publicKey, signature: signAuthChallenge(keys.privateKey, ch.serverId, ch.nonce) }))
  const mask = randomBytes(4), masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!))
  sock.write(Buffer.concat([payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]), mask, masked]))

  const before = authed.length
  await until(() => authed.length > before, 3000)
  return { sock, ws: authed[before]!.ws as { send(d: string | Uint8Array): number; getBufferedAmount(): number }, isClosed: () => closed }
}

test("starts stopped when disabled, pairs and approves with confirmation code, and removes immediately", async () => {
  const { bridge, store, authed, forwarded } = setup()
  expect(bridge.state().listening).toBe(false); expect(bridge.listeningPort()).toBeUndefined(); expect(() => bridge.startPairing()).toThrow()

  bridge.setEnabled(true)
  const port = bridge.listeningPort()!
  expect(port).toBeGreaterThan(0); expect(bridge.state().addresses).toEqual(["127.0.0.1"])

  const pairing = bridge.startPairing().pairing!, keys = generateDeviceKeypair()
  expect(pairing.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/)

  const c1 = await openWs(port)
  expect((await c1.next()).type).toBe("remote.challenge")
  c1.ws.send(JSON.stringify({ type: "agents.get" }))
  await expectRejected(c1); expect(forwarded).toEqual([])

  const { client: c2, ch: ch2 } = await sendPair(port, pairing.code.toLowerCase().replace("-", ""), "My iPhone", keys, pairing.code)
  const pendingMsg = await c2.next()
  expect(pendingMsg.type).toBe("remote.pair.pending")
  if (pendingMsg.type !== "remote.pair.pending") throw new Error("unreachable")

  const expectedCode = deriveConfirmCode(ch2.serverId, ch2.nonce, pairing.code, keys.publicKey)
  expect(pendingMsg.confirmCode).toBe(expectedCode)
  const pendingState = bridge.state().pairing?.pending!
  expect(pendingState.confirmCode).toBe(expectedCode)

  const approved = bridge.approvePairing(pendingState.id, "Pocket Phone")
  expect(await c2.next()).toMatchObject({ type: "remote.ready", deviceName: "Pocket Phone" })
  expect(approved.pairing).toBeUndefined(); expect(approved.devices).toHaveLength(1); expect(approved.devices[0]?.connected).toBe(true); expect(authed).toHaveLength(1)

  c2.ws.send(JSON.stringify({ type: "hello", protocol: 1, minProtocol: 1, appVersion: "test" }))
  await Bun.sleep(20); expect(forwarded).toHaveLength(1)

  const deviceId = store.list()[0]!.id
  bridge.removeDevice(deviceId)
  expect(await c2.waitClose()).toBe(4003); expect(bridge.state().devices).toEqual([])
  await expectRejected((await sendAuth(port, deviceId, keys)).client)
})

test("rate limits repeated auth failures without spamming approval UI", async () => {
  const { bridge } = setup()
  bridge.setEnabled(true)
  const port = bridge.listeningPort()!, keys = generateDeviceKeypair()
  for (let i = 0; i < 5; i++) await expectRejected((await sendPair(port, "AAAA-BBBB", "Spoof", keys)).client)
  expect(bridge.state().pairing).toBeUndefined()
  await expectRejected(await openWs(port), 4008)
})

test("times out idle pre-auth sockets and rebinds when Tailscale appears later", async () => {
  let available = false
  const store = new DeviceStore(join(tempDir, "devices-lazy.json"))
  store.setEnabled(true)
  const { bridge } = setup({
    store, authTimeoutMs: 60, watchIntervalMs: 10_000,
    tailscale: {
      status: async (): Promise<TailscaleStatus> => available
        ? { available: true, dnsName: "mac.tailnet.ts.net", ips: ["127.0.0.1"] }
        : { available: false, dnsName: "mac.tailnet.ts.net", ips: [], error: "Tailscale is starting." },
      whois: async () => undefined,
    },
  })

  expect(bridge.state().listening).toBe(false)
  await bridge.refresh()
  expect(bridge.state().listening).toBe(false); expect(bridge.state().error).toContain("Tailscale is starting")
  expect(() => bridge.startPairing()).toThrow("Tailscale is starting")

  available = true
  await bridge.refresh()
  expect(bridge.state().listening).toBe(true); expect(bridge.state().tailscale.dnsName).toBe("mac.tailnet.ts.net")

  const pairing = bridge.startPairing().pairing!, port = bridge.listeningPort()!
  const { client: badPending } = await pairPending(bridge, pairing.code, "Talkative Phone", generateDeviceKeypair())
  expect(bridge.state().pairing?.pending?.name).toBe("Talkative Phone")
  badPending.ws.send(JSON.stringify({ type: "hello" }))
  await expectRejected(badPending); expect(bridge.state().pairing?.pending).toBeUndefined()

  const idle = await openWs(port)
  expect((await idle.next()).type).toBe("remote.challenge")
  await expectRejected(idle, 4004)
})

test("drops a slow remote socket hitting backpressureLimit without stalling", async () => {
  const { bridge, store, authed } = setup({ backpressureLimit: 4096 })
  const keys = generateDeviceKeypair(), dev = store.addDevice({ name: "Slow Phone", publicKey: keys.publicKey })
  bridge.setEnabled(true)
  const { sock, ws, isClosed } = await openAuthedRawTcp(bridge.listeningPort()!, dev.id, keys, authed)
  sock.pause()
  const bigChunk = new Uint8Array(64 * 1024).fill(65)
  let dropped = false
  for (let i = 0; i < 64 && !dropped; i++) dropped = ws.send(bigChunk) === 0
  expect(dropped).toBe(true); await Bun.sleep(50); sock.resume(); sock.destroy(); expect(isClosed() || dropped).toBe(true)
})

test("drops a stalled remote socket by drain-progress timeout with generous backpressureLimit", async () => {
  let closes = 0
  const { bridge, store, authed } = setup({ backpressureLimit: 64 * 1024 * 1024, stallThresholdBytes: 1024, stallTimeoutMs: 50, stallCheckMs: 15, onClose: () => { closes++ } })
  const keys = generateDeviceKeypair(), dev = store.addDevice({ name: "Stalled Phone", publicKey: keys.publicKey })
  bridge.setEnabled(true)
  const { sock, ws } = await openAuthedRawTcp(bridge.listeningPort()!, dev.id, keys, authed)
  sock.pause()
  // Saturate OS loopback buffers (Linux defaults higher than macOS) so user-space bufferedAmount stays above stallThresholdBytes.
  const chunk = new Uint8Array(256 * 1024).fill(66)
  // The bridge may drop the socket while this still fills it, and a dropped socket has nothing buffered. So the most it held is what counts.
  let most = 0
  for (let i = 0; i < 96 && closes === 0 && most < 12 * 1024 * 1024; i++) { ws.send(chunk); most = Math.max(most, ws.getBufferedAmount()); if (i % 8 === 7) await Bun.sleep(5) }
  expect(most).toBeGreaterThan(1024)
  await until(() => closes > 0, 2000)
  expect(closes).toBe(1); expect(bridge.state().devices[0]?.connected).toBe(false); sock.resume(); sock.destroy()
})

test("updates lastSeenAt when a device disconnects", async () => {
  let clock = 10_000
  const store = new DeviceStore(join(tempDir, "devices-seen.json")), keys = generateDeviceKeypair(), dev = store.addDevice({ name: "Phone", publicKey: keys.publicKey, now: 1_000 })
  store.setEnabled(true)
  const { bridge } = setup({ store, now: () => clock })
  const client = await authReady(bridge.listeningPort()!, dev.id, keys)
  expect(store.find(dev.id)?.lastSeenAt).toBe(10_000)
  clock = 55_000; client.ws.close(); await client.waitClose(); await Bun.sleep(20)
  expect(store.find(dev.id)?.lastSeenAt).toBe(55_000)
})

test("caps concurrent pre-auth sockets per IP with 4008 and closes non-intentional stop with 1001", async () => {
  const { bridge, store } = setup()
  bridge.setEnabled(true)
  const port = bridge.listeningPort()!
  const idle = await Promise.all([openWs(port), openWs(port), openWs(port), openWs(port)])
  await expectRejected(await openWs(port), 4008)
  for (const s of idle) { s.ws.close(); await s.waitClose() }

  const { pairing } = bridge.startPairing(), keys = generateDeviceKeypair()
  const { client: pairClient, id } = await pairPending(bridge, pairing!.code, "iPad", keys)
  bridge.approvePairing(id, "iPad")
  const ready = await pairClient.next()
  if (ready.type !== "remote.ready") throw new Error("expected remote.ready")
  expect(store.find(ready.deviceId)).toBeDefined()

  const authedClient = await authReady(port, ready.deviceId, keys)
  bridge.stop(false)
  expect(await authedClient.waitClose()).toBe(1001)
})

test("handles pairing expiry, approval timeout 4005, rotation, duplicate pending/key, and self-disconnect", async () => {
  const exp = setup({ pairWindowMs: 45 }); exp.bridge.setEnabled(true)
  const expiredCode = exp.bridge.startPairing().pairing!.code, k1 = generateDeviceKeypair()
  await Bun.sleep(70); expect(exp.bridge.state().pairing).toBeUndefined()
  await expectRejected((await sendPair(exp.bridge.listeningPort()!, expiredCode, "Late", k1)).client)

  const main = setup({ pairWindowMs: 5_000, pairApprovalTimeoutMs: 50 }); main.bridge.setEnabled(true)
  const { client: timeoutClient } = await pairPending(main.bridge, main.bridge.startPairing().pairing!.code, "Slow Approver", k1)
  expect(main.bridge.state().pairing?.pending?.name).toBe("Slow Approver")
  await expectRejected(timeoutClient, 4005); expect(main.bridge.state().pairing?.pending).toBeUndefined()

  const long = setup({ pairWindowMs: 5_000, pairApprovalTimeoutMs: 5_000 }); long.bridge.setEnabled(true)
  const longPort = long.bridge.listeningPort()!, rotCode1 = long.bridge.startPairing().pairing!.code
  const { client: p1, id: pendingId1 } = await pairPending(long.bridge, rotCode1, "First", k1)
  await expectRejected((await sendPair(longPort, rotCode1, "Second", generateDeviceKeypair())).client, 4003, "Another pairing request is waiting on the Mac.")
  expect(long.bridge.state().pairing?.pending?.id).toBe(pendingId1)

  const rotCode2 = long.bridge.startPairing().pairing!.code
  expect(rotCode2).not.toBe(rotCode1); await expectRejected(p1)

  const { client: p3, id: vanishId } = await pairPending(long.bridge, rotCode2, "Vanishing", k1)
  p3.ws.close(); await p3.waitClose(); await Bun.sleep(20)
  expect(long.bridge.state().pairing?.pending).toBeUndefined(); expect(() => long.bridge.approvePairing(vanishId)).toThrow()

  long.store.addDevice({ name: "Existing", publicKey: k1.publicKey })
  await expectRejected((await sendPair(longPort, rotCode2, "Dup", k1)).client, 4003, "This device key is already registered.")
  expect(long.bridge.state().pairing?.pending).toBeUndefined()
})

test("rejects pre-auth binary, UTF-8 byte overflows, bad payloads/keys/sigs, and expires rate-limit window", async () => {
  let clock = 10_000
  const store = new DeviceStore(join(tempDir, "devices-preauth.json")), keys = generateDeviceKeypair(), wrongKeys = generateDeviceKeypair()
  const dev = store.addDevice({ name: "Trusted", publicKey: keys.publicKey, now: 1_000 })
  store.setEnabled(true)
  const { bridge, authed, forwarded } = setup({ store, now: () => clock }), port = bridge.listeningPort()!

  const sendPreauth = async (payload: string | Uint8Array<ArrayBuffer>) => { const c = await openWs(port); await c.next(); c.ws.send(payload); await expectRejected(c) }
  await sendPreauth(new Uint8Array([1, 2, 3]))
  const fatString = "🚀".repeat(5_000)
  expect(fatString.length).toBeLessThan(16_384); expect(Buffer.byteLength(fatString, "utf8")).toBeGreaterThan(16_384)
  await sendPreauth(fatString)
  await sendPreauth("{not-json")
  await expectRejected((await sendAuth(port, dev.id, keys, wrongKeys.publicKey, wrongKeys.privateKey)).client)
  await expectRejected((await sendAuth(port, dev.id, keys, keys.publicKey, wrongKeys.privateKey)).client)

  expect(authed).toEqual([]); expect(forwarded).toEqual([])
  await expectRejected(await openWs(port), 4008)

  clock += 61_000
  const recovered = await authReady(port, dev.id, keys)
  expect(authed).toHaveLength(1); recovered.ws.close(); await recovered.waitClose()
})

test("tracks multi-socket connections per device, revokes all sockets, and enriches whois metadata", async () => {
  let clock = 10_000, closes = 0
  const store = new DeviceStore(join(tempDir, "devices-whois.json"))
  store.setEnabled(true)
  const { bridge } = setup({
    store, bindAddresses: ["127.0.0.1"], now: () => clock, onClose: () => { closes++ },
    tailscale: { status: async () => ({ available: true, dnsName: "mac.tailnet.ts.net", ips: ["127.0.0.1"] }), whois: async () => ({ node: "iphone.tailnet.ts.net", user: "me@example.com", userId: 7 }) },
  })
  const port = bridge.listeningPort()!, keys = generateDeviceKeypair()
  const { client: pairWs, id } = await pairPending(bridge, bridge.startPairing().pairing!.code, "Enriched iPhone", keys)
  await until(() => Boolean(bridge.state().pairing?.pending?.tailscaleNode), 2000)
  expect(bridge.state().pairing?.pending).toMatchObject({ tailscaleNode: "iphone.tailnet.ts.net", tailscaleUser: "me@example.com" })

  bridge.approvePairing(id)
  const ready = await pairWs.next()
  if (ready.type !== "remote.ready") throw new Error("expected ready")
  const devId = ready.deviceId
  expect(store.find(devId)).toMatchObject({ tailscaleNode: "iphone.tailnet.ts.net", tailscaleUser: "me@example.com" })

  const secondWs = await authReady(port, devId, keys)
  clock = 30_000; pairWs.ws.close(); await pairWs.waitClose(); await Bun.sleep(20)
  expect(bridge.state().devices[0]?.connected).toBe(true); expect(store.find(devId)?.lastSeenAt).toBe(10_000)
  clock = 55_000; secondWs.ws.close(); await secondWs.waitClose(); await Bun.sleep(20)
  expect(bridge.state().devices[0]?.connected).toBe(false); expect(store.find(devId)?.lastSeenAt).toBe(55_000)

  const [sA, sB] = await Promise.all([authReady(port, devId, keys), authReady(port, devId, keys)])
  const closesBeforeRemove = closes
  bridge.removeDevice(devId)
  expect(await sA.waitClose()).toBe(4003); expect(await sB.waitClose()).toBe(4003); expect(closes - closesBeforeRemove).toBe(2)
})

test("fails closed on setEnabled(false) and removeDevice when saving throws, and retries failed partial binds", async () => {
  const lockedDir = join(tempDir, "locked-bridge")
  mkdirSync(lockedDir)
  const store = new DeviceStore(join(lockedDir, "devices.json")), keys = generateDeviceKeypair()
  const dev = store.addDevice({ name: "Lock Test", publicKey: keys.publicKey, now: 1_000 })
  store.setEnabled(true)
  const { bridge } = setup({ store }), port = bridge.listeningPort()!

  const c1 = await authReady(port, dev.id, keys)
  chmodSync(lockedDir, 0o500)
  try { expect(() => bridge.removeDevice(dev.id)).toThrow(); expect(await c1.waitClose()).toBe(4003); expect(store.find(dev.id)).toBeDefined() } finally { chmodSync(lockedDir, 0o700) }
  expect(bridge.removeDevice(dev.id).devices).toEqual([])

  const dev2 = store.addDevice({ name: "Toggle Off Test", publicKey: keys.publicKey, now: 2_000 })
  const c2 = await authReady(port, dev2.id, keys)
  chmodSync(lockedDir, 0o500)
  try {
    expect(() => bridge.setEnabled(false)).toThrow(); expect(await c2.waitClose()).toBe(4003)
    expect(bridge.state().enabled).toBe(false)
    expect(bridge.state().listening).toBe(false)
    expect(bridge.state().error).toContain("Could not save remote access setting")
    expect(bridge.state().devices.find((d) => d.id === dev2.id)?.connected).toBe(false)
    await bridge.refresh()
    expect(bridge.state().enabled).toBe(false)
    expect(bridge.state().listening).toBe(false)
  } finally { chmodSync(lockedDir, 0o700) }
  expect(bridge.setEnabled(false).error).toBeUndefined()

  const conflict = Bun.serve({ hostname: "::1", port: 0, fetch: () => new Response("busy") }), partialStore = new DeviceStore(join(tempDir, "partial.json"))
  partialStore.setEnabled(true)
  const { bridge: partial } = setup({
    store: partialStore, port: conflict.port!, watchIntervalMs: 25,
    tailscale: { status: async () => ({ available: true, dnsName: "mac.tailnet.ts.net", ips: ["127.0.0.1", "::1"] }), whois: async () => undefined },
  })
  try {
    await partial.refresh()
    expect(partial.state().listening).toBe(true); expect(partial.state().addresses).toEqual(["127.0.0.1"])
    expect(partial.state().error).toContain("Could not listen on all Tailscale addresses")
    conflict.stop(true)
    await until(() => partial.state().addresses.length === 2, 2000)
    expect(partial.state().addresses).toEqual(["127.0.0.1", "::1"]); expect(partial.state().error).toBeUndefined()
  } finally { conflict.stop(true) }
})

test("sends every field of a saved device to clients except its push registration", () => {
  const { bridge, store } = setup()
  const { id } = store.addDevice({ name: "Phone", publicKey: generateDeviceKeypair().publicKey, tailscaleNode: "phone.ts.net", tailscaleUser: "me", now: 100 })
  store.setPush(id, { token: "0f".repeat(32), key: Buffer.alloc(32, 7).toString("base64"), finished: true, phone: true })
  expect(bridge.state().devices).toEqual([{ id, name: "Phone", tailscaleNode: "phone.ts.net", tailscaleUser: "me", addedAt: 100, lastSeenAt: 100, connected: false }])
  expect(JSON.stringify(bridge.state())).not.toMatch(/token|key|push/i)
})

test("runs stallTimer only while at least one remote client is attached", async () => {
  const setInt = spyOn(globalThis, "setInterval"), clearInt = spyOn(globalThis, "clearInterval")
  try {
    const store = new DeviceStore(join(tempDir, "devices-stall-timer.json")), keys = generateDeviceKeypair()
    const dev = store.addDevice({ name: "Phone", publicKey: keys.publicKey })
    store.setEnabled(true)
    const { bridge } = setup({ store, stallCheckMs: 1234 })
    const stallCalls = () => setInt.mock.calls.filter(([, ms]) => ms === 1234).length
    expect(stallCalls()).toBe(0)

    const client = await authReady(bridge.listeningPort()!, dev.id, keys)
    expect(stallCalls()).toBe(1)
    const clearsBefore = clearInt.mock.calls.length
    client.ws.close()
    await client.waitClose()
    await until(() => clearInt.mock.calls.length > clearsBefore, 2000)

    const second = await authReady(bridge.listeningPort()!, dev.id, keys)
    expect(stallCalls()).toBe(2)
    second.ws.close()
    await second.waitClose()
  } finally {
    setInt.mockRestore()
    clearInt.mockRestore()
  }
})

test("backs off exponentially on persistent bind failure and recovers once the port frees", async () => {
  const conflict = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("busy") })
  const store = new DeviceStore(join(tempDir, "devices-bind-backoff.json"))
  store.setEnabled(true)
  const serve = spyOn(Bun, "serve")
  let clock = 10_000
  const { bridge } = setup({
    store, port: conflict.port!, watchIntervalMs: 25, now: () => clock,
    interfaces: () => ({ tailscale0: [{ address: "100.88.1.10", netmask: "255.192.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "100.88.1.10/10" }] }),
    tailscale: { status: async () => ({ available: true, dnsName: "mac.tailnet.ts.net", ips: ["127.0.0.1"] }), whois: async () => undefined },
  })
  try {
    await bridge.refresh()
    expect(bridge.state().listening).toBe(false)
    expect(bridge.state().error).toContain("Could not listen")
    await until(() => serve.mock.calls.length === 2, 1000)
    // Backoff window is now [10_000, 10_025); extra ticks must not re-attempt bind.
    await Bun.sleep(60)
    expect(serve.mock.calls.length).toBe(2)

    // At 10_025 the retry fires and doubles the backoff window to 50ms (until 10_075).
    clock = 10_025
    await until(() => serve.mock.calls.length === 3, 1000)
    clock = 10_050
    await Bun.sleep(60)
    expect(serve.mock.calls.length).toBe(3)

    // Once the port frees and the 50ms backoff expires, the next retry binds and clears the error.
    conflict.stop(true)
    clock = 10_075
    await until(() => bridge.state().listening, 2000)
    expect(bridge.state().error).toBeUndefined()
  } finally {
    conflict.stop(true)
    serve.mockRestore()
  }
})
