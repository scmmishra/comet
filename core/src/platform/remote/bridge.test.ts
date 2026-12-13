import { afterEach, beforeEach, expect, test } from "bun:test"
import type { DevicesState, RemoteServerMessage, TailscaleStatus } from "@comet/protocol"
import { createHash, randomBytes } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deriveConfirmCode, DeviceStore, generateDeviceKeypair, signAuthChallenge, signPairChallenge } from "./auth"
import { RemoteBridge, type RemoteBridgeOptions } from "./bridge"

let tempDir: string
const bridges: RemoteBridge[] = []

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "comet-remote-bridge-"))
})

afterEach(() => {
  while (bridges.length) bridges.pop()?.stop()
  rmSync(tempDir, { recursive: true, force: true })
})

function setup(overrides: Partial<RemoteBridgeOptions> = {}) {
  const store = overrides.store ?? new DeviceStore(join(tempDir, "devices.json"))
  const authed: { ws: unknown; deviceId: string }[] = []
  const forwarded: string[] = []
  const states: DevicesState[] = []
  const bridge = new RemoteBridge({
    store,
    port: 0,
    bindAddresses: ["127.0.0.1"],
    onAuthenticated: (ws, deviceId) => authed.push({ ws, deviceId }),
    onMessage: (_ws, raw) => forwarded.push(typeof raw === "string" ? raw : "<binary>"),
    onClose: () => {},
    onStateChanged: (state) => states.push(state),
    ...overrides,
  })
  bridges.push(bridge)
  bridge.start()
  return { bridge, store, authed, forwarded, states }
}

async function openWs(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  const inbox: RemoteServerMessage[] = []
  let closeCode: number | undefined
  ws.onmessage = (event) => {
    inbox.push(JSON.parse(String(event.data)) as RemoteServerMessage)
  }
  ws.onclose = (event) => {
    closeCode = event.code
  }
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve()
    ws.onerror = () => reject(new Error("WebSocket failed to open"))
  })
  const next = async (): Promise<RemoteServerMessage> => {
    const deadline = Date.now() + 3000
    while (inbox.length === 0) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for bridge message")
      await Bun.sleep(5)
    }
    return inbox.shift()!
  }
  const waitClose = async (): Promise<number> => {
    const deadline = Date.now() + 3000
    while (closeCode === undefined) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for close")
      await Bun.sleep(5)
    }
    return closeCode
  }
  return { ws, next, waitClose }
}

test("starts stopped when disabled, pairs and approves with confirmation code, and removes immediately", async () => {
  const { bridge, store, authed, forwarded } = setup()
  expect(bridge.state().listening).toBe(false)
  expect(bridge.listeningPort()).toBeUndefined()
  expect(() => bridge.startPairing()).toThrow()

  bridge.setEnabled(true)
  const port = bridge.listeningPort()!
  expect(port).toBeGreaterThan(0)
  expect(bridge.state().addresses).toEqual(["127.0.0.1"])

  const pairing = bridge.startPairing().pairing!
  expect(pairing.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/)

  const keys = generateDeviceKeypair()
  const c1 = await openWs(port)
  const challenge = await c1.next()
  expect(challenge.type).toBe("remote.challenge")
  if (challenge.type !== "remote.challenge") throw new Error("unreachable")

  // Messages before approval/auth never reach onMessage.
  c1.ws.send(JSON.stringify({ type: "agents.get" }))
  // Wait: wrong message closes c1, so reconnect cleanly for pairing.
  expect(await c1.next()).toMatchObject({ type: "remote.rejected" })
  expect(await c1.waitClose()).toBe(4003)
  expect(forwarded).toEqual([])

  const c2 = await openWs(port)
  const ch2 = await c2.next()
  if (ch2.type !== "remote.challenge") throw new Error("unreachable")

  c2.ws.send(
    JSON.stringify({
      type: "remote.pair",
      pairingCode: pairing.code.toLowerCase().replace("-", ""),
      name: "My iPhone",
      publicKey: keys.publicKey,
      signature: signPairChallenge(keys.privateKey, ch2.serverId, ch2.nonce, pairing.code),
    }),
  )
  const pendingMsg = await c2.next()
  expect(pendingMsg.type).toBe("remote.pair.pending")
  if (pendingMsg.type !== "remote.pair.pending") throw new Error("unreachable")

  const expectedCode = deriveConfirmCode(ch2.serverId, ch2.nonce, pairing.code, keys.publicKey)
  expect(pendingMsg.confirmCode).toBe(expectedCode)
  const pendingState = bridge.state().pairing?.pending!
  expect(pendingState.confirmCode).toBe(expectedCode)

  const approvedState = bridge.approvePairing(pendingState.id, "Pocket Phone")
  const ready = await c2.next()
  expect(ready).toMatchObject({ type: "remote.ready", deviceName: "Pocket Phone" })
  expect(approvedState.pairing).toBeUndefined()
  expect(approvedState.devices).toHaveLength(1)
  expect(approvedState.devices[0]?.connected).toBe(true)
  expect(authed).toHaveLength(1)

  c2.ws.send(JSON.stringify({ type: "hello", protocol: 1, minProtocol: 1, appVersion: "test" }))
  await Bun.sleep(20)
  expect(forwarded).toHaveLength(1)

  // Removing the device closes its live socket immediately and voids future auth.
  const deviceId = store.list()[0]!.id
  bridge.removeDevice(deviceId)
  expect(await c2.waitClose()).toBe(4003)
  expect(bridge.state().devices).toEqual([])

  const c3 = await openWs(port)
  const ch3 = await c3.next()
  if (ch3.type !== "remote.challenge") throw new Error("unreachable")
  c3.ws.send(
    JSON.stringify({
      type: "remote.auth",
      deviceId,
      publicKey: keys.publicKey,
      signature: signAuthChallenge(keys.privateKey, ch3.serverId, ch3.nonce),
    }),
  )
  expect(await c3.next()).toMatchObject({ type: "remote.rejected" })
  expect(await c3.waitClose()).toBe(4003)
})

test("rate limits repeated auth failures without spamming approval UI", async () => {
  const { bridge } = setup()
  bridge.setEnabled(true)
  const port = bridge.listeningPort()!
  const keys = generateDeviceKeypair()

  for (let i = 0; i < 5; i++) {
    const client = await openWs(port)
    const ch = await client.next()
    if (ch.type !== "remote.challenge") throw new Error("unreachable")
    client.ws.send(
      JSON.stringify({
        type: "remote.pair",
        pairingCode: "AAAA-BBBB",
        name: "Spoof",
        publicKey: keys.publicKey,
        signature: signPairChallenge(keys.privateKey, ch.serverId, ch.nonce, "AAAA-BBBB"),
      }),
    )
    expect(await client.next()).toMatchObject({ type: "remote.rejected" })
    expect(await client.waitClose()).toBe(4003)
  }

  expect(bridge.state().pairing).toBeUndefined()
  const throttled = await openWs(port)
  expect(await throttled.next()).toMatchObject({ type: "remote.rejected" })
  expect(await throttled.waitClose()).toBe(4008)
})

test("times out idle pre-auth sockets and rebinds when Tailscale appears later", async () => {
  let available = false
  const store = new DeviceStore(join(tempDir, "devices.json"))
  store.setEnabled(true)

  const bridge = new RemoteBridge({
    store,
    port: 0,
    authTimeoutMs: 60,
    watchIntervalMs: 10_000,
    tailscale: {
      async status(): Promise<TailscaleStatus> {
        return available
          ? { available: true, dnsName: "mac.tailnet.ts.net", ips: ["127.0.0.1"] }
          : { available: false, dnsName: "mac.tailnet.ts.net", ips: [], error: "Tailscale is starting." }
      },
      async whois() { return undefined },
    },
    onAuthenticated: () => {},
    onMessage: () => {},
    onClose: () => {},
  })
  bridges.push(bridge)
  bridge.start()

  await bridge.refresh()
  expect(bridge.state().listening).toBe(false)
  expect(bridge.state().error).toContain("Tailscale is starting")
  expect(() => bridge.startPairing()).toThrow("Tailscale is starting")

  available = true
  await bridge.refresh()
  expect(bridge.state().listening).toBe(true)
  expect(bridge.state().tailscale.dnsName).toBe("mac.tailnet.ts.net")

  // A premature message from a pending-pair socket closes it and clears pendingPair so another pair succeeds.
  const pairing = bridge.startPairing().pairing!
  const keys = generateDeviceKeypair()
  const badPending = await openWs(bridge.listeningPort()!)
  const pch = await badPending.next()
  if (pch.type !== "remote.challenge") throw new Error("unreachable")
  badPending.ws.send(JSON.stringify({
    type: "remote.pair",
    pairingCode: pairing.code,
    name: "Talkative Phone",
    publicKey: keys.publicKey,
    signature: signPairChallenge(keys.privateKey, pch.serverId, pch.nonce, pairing.code),
  }))
  expect((await badPending.next()).type).toBe("remote.pair.pending")
  expect(bridge.state().pairing?.pending?.name).toBe("Talkative Phone")
  badPending.ws.send(JSON.stringify({ type: "hello" }))
  expect(await badPending.next()).toMatchObject({ type: "remote.rejected" })
  expect(await badPending.waitClose()).toBe(4003)
  expect(bridge.state().pairing?.pending).toBeUndefined()

  const idle = await openWs(bridge.listeningPort()!)
  expect((await idle.next()).type).toBe("remote.challenge")
  expect(await idle.next()).toMatchObject({ type: "remote.rejected" })
  expect(await idle.waitClose()).toBe(4004)
})

async function openAuthedRawTcp(port: number, devId: string, keys: { publicKey: string; privateKey: string }, authed: { ws: unknown }[]) {
  const sock = createConnection({ host: "127.0.0.1", port })
  let rawBuf = Buffer.alloc(0)
  let closed = false
  sock.on("close", () => { closed = true })
  await new Promise<void>((resolve) => sock.once("connect", resolve))

  const wsKey = randomBytes(16).toString("base64")
  sock.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`)
  const expectedAccept = createHash("sha1").update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")
  const headerEnd = await new Promise<number>((resolve) => {
    const onData = (chunk: Buffer) => {
      rawBuf = Buffer.concat([rawBuf, chunk])
      const idx = rawBuf.indexOf("\r\n\r\n")
      if (idx >= 0) {
        sock.off("data", onData)
        resolve(idx)
      }
    }
    sock.on("data", onData)
  })
  expect(rawBuf.subarray(0, headerEnd).toString()).toContain(expectedAccept)
  let frameBuf: Buffer = rawBuf.subarray(headerEnd + 4)
  if (frameBuf.length === 0) {
    frameBuf = await new Promise<Buffer>((resolve) => sock.once("data", resolve))
  }
  const len = frameBuf[1]! & 0x7f
  const chJson = frameBuf.subarray(len === 126 ? 4 : 2, (len === 126 ? 4 : 2) + (len === 126 ? frameBuf.readUInt16BE(2) : len)).toString()
  const ch = JSON.parse(chJson) as Extract<RemoteServerMessage, { type: "remote.challenge" }>

  const authMsg = JSON.stringify({
    type: "remote.auth",
    deviceId: devId,
    publicKey: keys.publicKey,
    signature: signAuthChallenge(keys.privateKey, ch.serverId, ch.nonce),
  })
  const payload = Buffer.from(authMsg)
  const mask = randomBytes(4)
  const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!))
  const hdr = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff])
  sock.write(Buffer.concat([hdr, mask, masked]))

  const before = authed.length
  const deadline = Date.now() + 3000
  while (authed.length === before && Date.now() < deadline) await Bun.sleep(5)
  expect(authed.length).toBeGreaterThan(before)
  return {
    sock,
    ws: authed[before]!.ws as { send(d: string | Uint8Array): number; getBufferedAmount(): number },
    isClosed: () => closed,
  }
}

test("drops a slow remote socket hitting backpressureLimit without stalling", async () => {
  const { bridge, store, authed } = setup({ backpressureLimit: 4096 })
  const keys = generateDeviceKeypair()
  const dev = store.addDevice({ name: "Slow Phone", publicKey: keys.publicKey })
  bridge.setEnabled(true)

  const { sock, ws, isClosed } = await openAuthedRawTcp(bridge.listeningPort()!, dev.id, keys, authed)
  sock.pause()
  const bigChunk = new Uint8Array(64 * 1024).fill(65)
  let dropped = false
  for (let i = 0; i < 64; i++) {
    if (ws.send(bigChunk) === 0) {
      dropped = true
      break
    }
  }
  expect(dropped).toBe(true)
  await Bun.sleep(50)
  sock.resume()
  sock.destroy()
  expect(isClosed() || dropped).toBe(true)
})

test("drops a stalled remote socket by drain-progress timeout with generous backpressureLimit", async () => {
  let closes = 0
  const { bridge, store, authed } = setup({
    backpressureLimit: 16 * 1024 * 1024,
    stallThresholdBytes: 1024,
    stallTimeoutMs: 50,
    stallCheckMs: 15,
    onClose: () => { closes++ },
  })
  const keys = generateDeviceKeypair()
  const dev = store.addDevice({ name: "Stalled Phone", publicKey: keys.publicKey })
  bridge.setEnabled(true)

  const { sock, ws } = await openAuthedRawTcp(bridge.listeningPort()!, dev.id, keys, authed)
  sock.pause()
  // Fill kernel loopback buffers so user-space bufferedAmount remains above stallThresholdBytes.
  const chunk = new Uint8Array(256 * 1024).fill(66)
  for (let i = 0; i < 32; i++) {
    ws.send(chunk)
    if (ws.getBufferedAmount() > 2 * 1024 * 1024) break
  }
  expect(ws.getBufferedAmount()).toBeGreaterThan(1024)
  const deadline = Date.now() + 2000
  while (closes === 0 && Date.now() < deadline) await Bun.sleep(10)
  expect(closes).toBe(1)
  expect(bridge.state().devices[0]?.connected).toBe(false)
  sock.resume()
  sock.destroy()
})

test("updates lastSeenAt when a device disconnects", async () => {
  let clock = 10_000
  const store = new DeviceStore(join(tempDir, "devices.json"))
  const keys = generateDeviceKeypair()
  const dev = store.addDevice({ name: "Phone", publicKey: keys.publicKey, now: 1_000 })
  store.setEnabled(true)

  const bridge = new RemoteBridge({
    store,
    port: 0,
    bindAddresses: ["127.0.0.1"],
    now: () => clock,
    onAuthenticated: () => {},
    onMessage: () => {},
    onClose: () => {},
  })
  bridges.push(bridge)
  bridge.start()

  const client = await openWs(bridge.listeningPort()!)
  const ch = await client.next()
  if (ch.type !== "remote.challenge") throw new Error("unreachable")
  client.ws.send(JSON.stringify({
    type: "remote.auth",
    deviceId: dev.id,
    publicKey: keys.publicKey,
    signature: signAuthChallenge(keys.privateKey, ch.serverId, ch.nonce),
  }))
  expect((await client.next()).type).toBe("remote.ready")
  expect(store.find(dev.id)?.lastSeenAt).toBe(10_000)

  clock = 55_000
  client.ws.close()
  await client.waitClose()
  await Bun.sleep(20)
  expect(store.find(dev.id)?.lastSeenAt).toBe(55_000)
})

test("caps concurrent pre-auth sockets per IP with 4008 and closes non-intentional stop with 1001", async () => {
  const { bridge, store } = setup()
  bridge.setEnabled(true)
  const port = bridge.listeningPort()!

  // Open 4 idle pre-auth sockets (the per-IP cap); the 5th is rejected immediately with 4008.
  const idle = await Promise.all([openWs(port), openWs(port), openWs(port), openWs(port)])
  const extra = await openWs(port)
  expect(await extra.next()).toMatchObject({ type: "remote.rejected" })
  expect(await extra.waitClose()).toBe(4008)
  for (const s of idle) {
    s.ws.close()
    await s.waitClose()
  }

  // Now attach a paired device and verify non-intentional bridge.stop(false) sends 1001 Going Away.
  const { pairing } = bridge.startPairing()
  const keys = generateDeviceKeypair()
  const pairClient = await openWs(port)
  const challenge = await pairClient.next()
  if (challenge.type !== "remote.challenge") throw new Error("expected remote.challenge")
  pairClient.ws.send(JSON.stringify({
    type: "remote.pair",
    pairingCode: pairing!.code,
    name: "iPad",
    publicKey: keys.publicKey,
    signature: signPairChallenge(keys.privateKey, challenge.serverId, challenge.nonce, pairing!.code),
  }))
  const pending = await pairClient.next()
  if (pending.type !== "remote.pair.pending") throw new Error("expected remote.pair.pending")
  bridge.approvePairing(bridge.state().pairing!.pending!.id, "iPad")
  const ready = await pairClient.next()
  if (ready.type !== "remote.ready") throw new Error("expected remote.ready")
  expect(store.find(ready.deviceId)).toBeDefined()

  const authedClient = await openWs(port)
  const authChallenge = await authedClient.next()
  if (authChallenge.type !== "remote.challenge") throw new Error("expected remote.challenge")
  authedClient.ws.send(JSON.stringify({
    type: "remote.auth",
    deviceId: ready.deviceId,
    publicKey: keys.publicKey,
    signature: signAuthChallenge(keys.privateKey, authChallenge.serverId, authChallenge.nonce),
  }))
  const authedReady = await authedClient.next()
  expect(authedReady.type).toBe("remote.ready")

  bridge.stop(false)
  expect(await authedClient.waitClose()).toBe(1001)
})

test("handles pairing expiry, approval timeout 4005, rotation, duplicate pending/key, and self-disconnect", async () => {
  // 1. Pairing window expiration rejects subsequent attempts.
  const exp = setup({ pairWindowMs: 45 })
  exp.bridge.setEnabled(true)
  const expPort = exp.bridge.listeningPort()!
  const expiredCode = exp.bridge.startPairing().pairing!.code
  await Bun.sleep(70)
  expect(exp.bridge.state().pairing).toBeUndefined()

  const lateClient = await openWs(expPort)
  const lateCh = await lateClient.next()
  if (lateCh.type !== "remote.challenge") throw new Error("expected challenge")
  const k1 = generateDeviceKeypair()
  lateClient.ws.send(JSON.stringify({
    type: "remote.pair",
    pairingCode: expiredCode,
    name: "Late",
    publicKey: k1.publicKey,
    signature: signPairChallenge(k1.privateKey, lateCh.serverId, lateCh.nonce, expiredCode),
  }))
  expect(await lateClient.next()).toMatchObject({ type: "remote.rejected" })
  expect(await lateClient.waitClose()).toBe(4003)

  // 2. Approval timeout closes waiting pending socket with 4005 and clears pending state.
  const main = setup({ pairWindowMs: 5_000, pairApprovalTimeoutMs: 50 })
  main.bridge.setEnabled(true)
  const port = main.bridge.listeningPort()!
  const code1 = main.bridge.startPairing().pairing!.code

  const timeoutClient = await openWs(port)
  const chTimeout = await timeoutClient.next()
  if (chTimeout.type !== "remote.challenge") throw new Error("expected challenge")
  timeoutClient.ws.send(JSON.stringify({
    type: "remote.pair",
    pairingCode: code1,
    name: "Slow Approver",
    publicKey: k1.publicKey,
    signature: signPairChallenge(k1.privateKey, chTimeout.serverId, chTimeout.nonce, code1),
  }))
  expect((await timeoutClient.next()).type).toBe("remote.pair.pending")
  expect(main.bridge.state().pairing?.pending?.name).toBe("Slow Approver")
  expect(await timeoutClient.next()).toMatchObject({ type: "remote.rejected" })
  expect(await timeoutClient.waitClose()).toBe(4005)
  expect(main.bridge.state().pairing?.pending).toBeUndefined()

  // 3. Long approval window for rotation, duplicate pending, self-disconnect, and duplicate public key tests.
  const long = setup({ pairWindowMs: 5_000, pairApprovalTimeoutMs: 5_000 })
  long.bridge.setEnabled(true)
  const longPort = long.bridge.listeningPort()!
  const rotCode1 = long.bridge.startPairing().pairing!.code

  const p1 = await openWs(longPort)
  const pch1 = await p1.next()
  if (pch1.type !== "remote.challenge") throw new Error("expected challenge")
  p1.ws.send(JSON.stringify({
    type: "remote.pair",
    pairingCode: rotCode1,
    name: "First",
    publicKey: k1.publicKey,
    signature: signPairChallenge(k1.privateKey, pch1.serverId, pch1.nonce, rotCode1),
  }))
  expect((await p1.next()).type).toBe("remote.pair.pending")
  const pendingId1 = long.bridge.state().pairing!.pending!.id

  // Second concurrent pair request is rejected without displacing the first pending request.
  const k2 = generateDeviceKeypair()
  const p2 = await openWs(longPort)
  const pch2 = await p2.next()
  if (pch2.type !== "remote.challenge") throw new Error("expected challenge")
  p2.ws.send(JSON.stringify({
    type: "remote.pair",
    pairingCode: rotCode1,
    name: "Second",
    publicKey: k2.publicKey,
    signature: signPairChallenge(k2.privateKey, pch2.serverId, pch2.nonce, rotCode1),
  }))
  expect(await p2.next()).toMatchObject({ type: "remote.rejected", reason: "Another pairing request is waiting on the Mac." })
  expect(await p2.waitClose()).toBe(4003)
  expect(long.bridge.state().pairing?.pending?.id).toBe(pendingId1)

  // Calling startPairing again rejects p1 and rotates the pairing code.
  const rotCode2 = long.bridge.startPairing().pairing!.code
  expect(rotCode2).not.toBe(rotCode1)
  expect(await p1.next()).toMatchObject({ type: "remote.rejected" })
  expect(await p1.waitClose()).toBe(4003)

  // Pending device disconnecting clears pending state and invalidates approvePairing(id).
  const p3 = await openWs(longPort)
  const pch3 = await p3.next()
  if (pch3.type !== "remote.challenge") throw new Error("expected challenge")
  p3.ws.send(JSON.stringify({
    type: "remote.pair",
    pairingCode: rotCode2,
    name: "Vanishing",
    publicKey: k1.publicKey,
    signature: signPairChallenge(k1.privateKey, pch3.serverId, pch3.nonce, rotCode2),
  }))
  expect((await p3.next()).type).toBe("remote.pair.pending")
  const vanishId = long.bridge.state().pairing!.pending!.id
  p3.ws.close()
  await p3.waitClose()
  await Bun.sleep(20)
  expect(long.bridge.state().pairing?.pending).toBeUndefined()
  expect(() => long.bridge.approvePairing(vanishId)).toThrow()

  // Register k1 already, then verify re-pairing with k1 is rejected as already registered.
  long.store.addDevice({ name: "Existing", publicKey: k1.publicKey })
  const dupClient = await openWs(longPort)
  const dupCh = await dupClient.next()
  if (dupCh.type !== "remote.challenge") throw new Error("expected challenge")
  dupClient.ws.send(JSON.stringify({
    type: "remote.pair",
    pairingCode: rotCode2,
    name: "Dup",
    publicKey: k1.publicKey,
    signature: signPairChallenge(k1.privateKey, dupCh.serverId, dupCh.nonce, rotCode2),
  }))
  expect(await dupClient.next()).toMatchObject({ type: "remote.rejected", reason: "This device key is already registered." })
  expect(await dupClient.waitClose()).toBe(4003)
  expect(long.bridge.state().pairing?.pending).toBeUndefined()
})

test("rejects pre-auth binary, UTF-8 byte overflows, bad payloads/keys/sigs, and expires rate-limit window", async () => {
  let clock = 10_000
  const store = new DeviceStore(join(tempDir, "devices.json"))
  const keys = generateDeviceKeypair()
  const wrongKeys = generateDeviceKeypair()
  const dev = store.addDevice({ name: "Trusted", publicKey: keys.publicKey, now: 1_000 })
  store.setEnabled(true)

  const authed: unknown[] = []
  const forwarded: unknown[] = []
  const bridge = new RemoteBridge({
    store,
    port: 0,
    bindAddresses: ["127.0.0.1"],
    now: () => clock,
    onAuthenticated: (ws) => authed.push(ws),
    onMessage: (_ws, raw) => forwarded.push(raw),
    onClose: () => {},
  })
  bridges.push(bridge)
  bridge.start()
  const port = bridge.listeningPort()!

  // 1. Binary frame pre-auth.
  const binClient = await openWs(port)
  await binClient.next()
  binClient.ws.send(new Uint8Array([1, 2, 3]))
  expect(await binClient.next()).toMatchObject({ type: "remote.rejected" })
  expect(await binClient.waitClose()).toBe(4003)

  // 2. Multi-byte UTF-8 payload under 16_384 UTF-16 code units (~10k chars) but over 16_384 UTF-8 bytes (~20k bytes).
  const fatString = "🚀".repeat(5_000)
  expect(fatString.length).toBeLessThan(16_384)
  expect(Buffer.byteLength(fatString, "utf8")).toBeGreaterThan(16_384)
  const utf8Client = await openWs(port)
  await utf8Client.next()
  utf8Client.ws.send(fatString)
  expect(await utf8Client.next()).toMatchObject({ type: "remote.rejected" })
  expect(await utf8Client.waitClose()).toBe(4003)

  // 3. Malformed JSON, wrong publicKey, and bad signature accumulate up to 5 failures.
  const badCases = [
    async () => "{not-json",
    async (ch: Extract<RemoteServerMessage, { type: "remote.challenge" }>) =>
      JSON.stringify({
        type: "remote.auth",
        deviceId: dev.id,
        publicKey: wrongKeys.publicKey,
        signature: signAuthChallenge(wrongKeys.privateKey, ch.serverId, ch.nonce),
      }),
    async (ch: Extract<RemoteServerMessage, { type: "remote.challenge" }>) =>
      JSON.stringify({
        type: "remote.auth",
        deviceId: dev.id,
        publicKey: keys.publicKey,
        signature: signAuthChallenge(wrongKeys.privateKey, ch.serverId, ch.nonce),
      }),
  ]
  for (const buildPayload of badCases) {
    const c = await openWs(port)
    const ch = await c.next()
    if (ch.type !== "remote.challenge") throw new Error("expected challenge")
    c.ws.send(await buildPayload(ch))
    expect(await c.next()).toMatchObject({ type: "remote.rejected" })
    expect(await c.waitClose()).toBe(4003)
  }

  expect(authed).toEqual([])
  expect(forwarded).toEqual([])

  // 5 failures reached -> next connection is immediately rate-limited with 4008.
  const throttled = await openWs(port)
  expect(await throttled.next()).toMatchObject({ type: "remote.rejected" })
  expect(await throttled.waitClose()).toBe(4008)

  // Advance clock past the 60s failure window -> valid auth succeeds.
  clock += 61_000
  const recovered = await openWs(port)
  const chOk = await recovered.next()
  if (chOk.type !== "remote.challenge") throw new Error("expected challenge")
  recovered.ws.send(JSON.stringify({
    type: "remote.auth",
    deviceId: dev.id,
    publicKey: keys.publicKey,
    signature: signAuthChallenge(keys.privateKey, chOk.serverId, chOk.nonce),
  }))
  expect(await recovered.next()).toMatchObject({ type: "remote.ready", deviceId: dev.id })
  expect(authed).toHaveLength(1)
  recovered.ws.close()
  await recovered.waitClose()
})

test("tracks multi-socket connections per device, revokes all sockets, and enriches whois metadata", async () => {
  let clock = 10_000
  let closes = 0
  const store = new DeviceStore(join(tempDir, "devices.json"))
  store.setEnabled(true)

  const bridge = new RemoteBridge({
    store,
    port: 0,
    bindAddresses: ["127.0.0.1"],
    now: () => clock,
    tailscale: {
      async status() { return { available: true, dnsName: "mac.tailnet.ts.net", ips: ["127.0.0.1"] } },
      async whois() { return { node: "iphone.tailnet.ts.net", user: "me@example.com", userId: 7 } },
    },
    onAuthenticated: () => {},
    onMessage: () => {},
    onClose: () => { closes++ },
  })
  bridges.push(bridge)
  bridge.start()
  const port = bridge.listeningPort()!

  // Pair first and verify whois enrichment lands on both pending and stored device.
  const code = bridge.startPairing().pairing!.code
  const keys = generateDeviceKeypair()
  const pairWs = await openWs(port)
  const pch = await pairWs.next()
  if (pch.type !== "remote.challenge") throw new Error("expected challenge")
  pairWs.ws.send(JSON.stringify({
    type: "remote.pair",
    pairingCode: code,
    name: "Enriched iPhone",
    publicKey: keys.publicKey,
    signature: signPairChallenge(keys.privateKey, pch.serverId, pch.nonce, code),
  }))
  expect((await pairWs.next()).type).toBe("remote.pair.pending")
  const whoisDeadline = Date.now() + 2000
  while (!bridge.state().pairing?.pending?.tailscaleNode && Date.now() < whoisDeadline) await Bun.sleep(5)
  expect(bridge.state().pairing?.pending).toMatchObject({
    tailscaleNode: "iphone.tailnet.ts.net",
    tailscaleUser: "me@example.com",
  })

  bridge.approvePairing(bridge.state().pairing!.pending!.id)
  const ready = await pairWs.next()
  if (ready.type !== "remote.ready") throw new Error("expected ready")
  const devId = ready.deviceId
  expect(store.find(devId)).toMatchObject({ tailscaleNode: "iphone.tailnet.ts.net", tailscaleUser: "me@example.com" })

  // Open second concurrent socket for the same deviceId.
  const secondWs = await openWs(port)
  const ch2 = await secondWs.next()
  if (ch2.type !== "remote.challenge") throw new Error("expected challenge")
  secondWs.ws.send(JSON.stringify({
    type: "remote.auth",
    deviceId: devId,
    publicKey: keys.publicKey,
    signature: signAuthChallenge(keys.privateKey, ch2.serverId, ch2.nonce),
  }))
  expect((await secondWs.next()).type).toBe("remote.ready")

  // Closing the first socket leaves connected=true and does not stamp lastSeenAt yet.
  clock = 30_000
  pairWs.ws.close()
  await pairWs.waitClose()
  await Bun.sleep(20)
  expect(bridge.state().devices[0]?.connected).toBe(true)
  expect(store.find(devId)?.lastSeenAt).toBe(10_000)

  // Closing the final socket clears connected and updates lastSeenAt.
  clock = 55_000
  secondWs.ws.close()
  await secondWs.waitClose()
  await Bun.sleep(20)
  expect(bridge.state().devices[0]?.connected).toBe(false)
  expect(store.find(devId)?.lastSeenAt).toBe(55_000)

  // Reconnect two sockets and verify removeDevice closes both concurrently.
  const sA = await openWs(port)
  const cA = await sA.next()
  if (cA.type !== "remote.challenge") throw new Error("expected challenge")
  sA.ws.send(JSON.stringify({
    type: "remote.auth",
    deviceId: devId,
    publicKey: keys.publicKey,
    signature: signAuthChallenge(keys.privateKey, cA.serverId, cA.nonce),
  }))
  expect((await sA.next()).type).toBe("remote.ready")

  const sB = await openWs(port)
  const cB = await sB.next()
  if (cB.type !== "remote.challenge") throw new Error("expected challenge")
  sB.ws.send(JSON.stringify({
    type: "remote.auth",
    deviceId: devId,
    publicKey: keys.publicKey,
    signature: signAuthChallenge(keys.privateKey, cB.serverId, cB.nonce),
  }))
  expect((await sB.next()).type).toBe("remote.ready")

  const closesBeforeRemove = closes
  bridge.removeDevice(devId)
  expect(await sA.waitClose()).toBe(4003)
  expect(await sB.waitClose()).toBe(4003)
  expect(closes - closesBeforeRemove).toBe(2)
})

test("fails closed on setEnabled(false) and removeDevice when saving throws, and retries failed partial binds", async () => {
  const lockedDir = join(tempDir, "locked-bridge")
  mkdirSync(lockedDir)
  const store = new DeviceStore(join(lockedDir, "devices.json"))
  const keys = generateDeviceKeypair()
  const dev = store.addDevice({ name: "Lock Test", publicKey: keys.publicKey, now: 1_000 })
  store.setEnabled(true)

  const bridge = new RemoteBridge({
    store,
    port: 0,
    bindAddresses: ["127.0.0.1"],
    onAuthenticated: () => {},
    onMessage: () => {},
    onClose: () => {},
  })
  bridges.push(bridge)
  bridge.start()
  const port = bridge.listeningPort()!

  const attach = async (deviceId: string) => {
    const client = await openWs(port)
    const ch = await client.next()
    if (ch.type !== "remote.challenge") throw new Error("expected challenge")
    client.ws.send(JSON.stringify({
      type: "remote.auth",
      deviceId,
      publicKey: keys.publicKey,
      signature: signAuthChallenge(keys.privateKey, ch.serverId, ch.nonce),
    }))
    expect((await client.next()).type).toBe("remote.ready")
    return client
  }

  const c1 = await attach(dev.id)
  chmodSync(lockedDir, 0o500)
  try {
    // removeDevice closes the live socket first, throws on write failure, and keeps device in store for retry.
    expect(() => bridge.removeDevice(dev.id)).toThrow()
    expect(await c1.waitClose()).toBe(4003)
    expect(store.find(dev.id)).toBeDefined()
  } finally {
    chmodSync(lockedDir, 0o700)
  }
  expect(bridge.removeDevice(dev.id).devices).toEqual([])

  // Re-add a device, attach, lock dir, and verify setEnabled(false) tears down listeners even when saving throws.
  const dev2 = store.addDevice({ name: "Toggle Off Test", publicKey: keys.publicKey, now: 2_000 })
  const c2 = await attach(dev2.id)
  expect(c2).toBeDefined()
  chmodSync(lockedDir, 0o500)
  try {
    expect(() => bridge.setEnabled(false)).toThrow()
    expect(await c2.waitClose()).toBe(4003)
    expect(bridge.state().listening).toBe(false)
    expect(bridge.state().devices.find((d) => d.id === dev2.id)?.connected).toBe(false)
  } finally {
    chmodSync(lockedDir, 0o700)
  }

  // Partial bind failure surfaces bindError even with another listener active, and watchTimer retries missing IP.
  const conflict = Bun.serve({ hostname: "::1", port: 0, fetch: () => new Response("busy") })
  const sharedPort = conflict.port!
  const partialStore = new DeviceStore(join(tempDir, "partial.json"))
  partialStore.setEnabled(true)
  const partialBridge = new RemoteBridge({
    store: partialStore,
    port: sharedPort,
    watchIntervalMs: 25,
    tailscale: {
      async status() { return { available: true, dnsName: "mac.tailnet.ts.net", ips: ["127.0.0.1", "::1"] } },
      async whois() { return undefined },
    },
    onAuthenticated: () => {},
    onMessage: () => {},
    onClose: () => {},
  })
  bridges.push(partialBridge)
  partialBridge.start()
  try {
    await partialBridge.refresh()
    expect(partialBridge.state().listening).toBe(true)
    expect(partialBridge.state().addresses).toEqual(["127.0.0.1"])
    expect(partialBridge.state().error).toContain("Could not listen on all Tailscale addresses")

    conflict.stop(true)
    const retryDeadline = Date.now() + 2_000
    while (partialBridge.state().addresses.length < 2 && Date.now() < retryDeadline) await Bun.sleep(15)
    expect(partialBridge.state().addresses).toEqual(["127.0.0.1", "::1"])
    expect(partialBridge.state().error).toBeUndefined()
  } finally {
    conflict.stop(true)
  }
})
