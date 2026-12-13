import { afterEach, beforeEach, expect, test } from "bun:test"
import type { DevicesState, RemoteServerMessage, TailscaleStatus } from "@comet/protocol"
import { createHash, randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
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
          : { available: false, ips: [], error: "Tailscale is starting." }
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

  available = true
  await bridge.refresh()
  expect(bridge.state().listening).toBe(true)
  expect(bridge.state().tailscale.dnsName).toBe("mac.tailnet.ts.net")

  const idle = await openWs(bridge.listeningPort()!)
  expect((await idle.next()).type).toBe("remote.challenge")
  expect(await idle.next()).toMatchObject({ type: "remote.rejected" })
  expect(await idle.waitClose()).toBe(4004)
})

test("drops a slow remote socket hitting backpressureLimit without stalling", async () => {
  const { bridge, store, authed } = setup({ backpressureLimit: 4096 })
  const keys = generateDeviceKeypair()
  const dev = store.addDevice({ name: "Slow Phone", publicKey: keys.publicKey })
  bridge.setEnabled(true)
  const port = bridge.listeningPort()!

  // Connect raw TCP socket, perform HTTP WebSocket upgrade, answer remote.auth, then pause reading so TCP buffers fill.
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
    deviceId: dev.id,
    publicKey: keys.publicKey,
    signature: signAuthChallenge(keys.privateKey, ch.serverId, ch.nonce),
  })
  const payload = Buffer.from(authMsg)
  const mask = randomBytes(4)
  const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!))
  const hdr = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff])
  sock.write(Buffer.concat([hdr, mask, masked]))

  const deadline = Date.now() + 3000
  while (authed.length === 0 && Date.now() < deadline) await Bun.sleep(5)
  expect(authed).toHaveLength(1)

  sock.pause()
  const ws = authed[0]!.ws as { send(d: string | Uint8Array): number }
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
  expect(closed || dropped).toBe(true)
})
