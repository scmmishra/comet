import type { ClientMessage, RemoteClientMessage, RemoteServerMessage } from "@comet/protocol"
import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto"
import { ReferenceWireClient } from "./client"

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex")
const KEY_BYTES = 32

export interface RemoteKeypair {
  readonly publicKey: string
  readonly privateKey: string
}

export class RemoteConnectError extends Error {}

export class RemoteRejectError extends Error {
  constructor(message: string, readonly closeCode?: number) {
    super(message)
  }
}

export function generateRemoteKeypair(): RemoteKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" }) as Buffer
  return {
    publicKey: spki.subarray(-KEY_BYTES).toString("base64"),
    privateKey: pkcs8.subarray(-KEY_BYTES).toString("base64"),
  }
}

export const normalizePairingCode = (code: string): string => code.trim().toUpperCase().replace(/[^A-Z0-9]/g, "")

function signPayload(privateKeyB64: string, payload: string): string {
  const seed = Buffer.from(privateKeyB64, "base64")
  const key = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" })
  return sign(null, Buffer.from(payload, "utf8"), key).toString("base64")
}

export function deriveConfirmCode(serverId: string, nonce: string, pairingCode: string, publicKey: string): string {
  const input = `comet-confirm-v1\n${serverId}\n${nonce}\n${normalizePairingCode(pairingCode)}\n${publicKey}`
  const digits = String(createHash("sha256").update(input, "utf8").digest().readUInt32BE(0) % 1_000_000).padStart(6, "0")
  return `${digits.slice(0, 3)} ${digits.slice(3)}`
}

export function formatRemoteWsUrl(host: string, port: number): string {
  const formatted = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
  return `ws://${formatted}:${port}`
}

export function parsePairingUri(raw: string): { readonly host?: string; readonly ip?: string; readonly port: number; readonly code: string } {
  const url = new URL(raw)
  if (url.protocol !== "comet:" || url.hostname !== "pair") throw new Error("Not a Comet pairing URI.")
  const port = Number.parseInt(url.searchParams.get("port") ?? "", 10)
  const code = url.searchParams.get("code")?.trim() ?? ""
  const host = url.searchParams.get("host")?.trim() || undefined
  const ip = url.searchParams.get("ip")?.trim() || undefined
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !code || (!host && !ip)) {
    throw new Error("Pairing URI is incomplete.")
  }
  return { ...(host ? { host } : {}), ...(ip ? { ip } : {}), port, code }
}

export async function openRawRemote(url: string) {
  const ws = new WebSocket(url)
  const queue: RemoteServerMessage[] = []
  let closed = false
  let closeCode: number | undefined
  let waiter: (() => void) | undefined
  const wake = () => {
    const fn = waiter
    waiter = undefined
    fn?.()
  }
  // Attach handlers before awaiting "open" so an immediate server `remote.challenge` frame is never dropped.
  ws.onmessage = (event) => {
    if (typeof event.data === "string") {
      queue.push(JSON.parse(event.data) as RemoteServerMessage)
      wake()
    }
  }
  ws.onclose = (event) => {
    closed = true
    closeCode = event.code
    wake()
  }
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      ws.removeEventListener("open", onOpen)
      ws.removeEventListener("error", onError)
    }
    const onOpen = () => {
      cleanup()
      resolve()
    }
    const onError = () => {
      cleanup()
      reject(new RemoteConnectError(`Failed to connect WebSocket to ${url}`))
    }
    ws.addEventListener("open", onOpen)
    ws.addEventListener("error", onError)
  })
  const next = async (timeoutMs = 8_000): Promise<RemoteServerMessage> => {
    const deadline = Date.now() + timeoutMs
    while (queue.length === 0) {
      if (closed) throw new RemoteRejectError(`Connection closed before remote message (code ${closeCode})`, closeCode)
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error("Timed out waiting for remote bridge message.")
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { waiter = undefined; resolve() }, Math.min(remaining, 100))
        waiter = () => { clearTimeout(timer); resolve() }
      })
    }
    return queue.shift()!
  }
  const send = (message: RemoteClientMessage) => ws.send(JSON.stringify(message))
  const detach = () => {
    ws.onmessage = null
    ws.onclose = null
    return ws
  }
  const waitClose = async (timeoutMs = 5_000): Promise<number> => {
    const deadline = Date.now() + timeoutMs
    while (!closed && Date.now() < deadline) await Bun.sleep(10)
    if (!closed) throw new Error("Timed out waiting for remote WebSocket close.")
    return closeCode!
  }
  return { ws, send, next, waitClose, detach, close: () => ws.close(), closeCode: () => closeCode }
}

export interface PairedRemote {
  readonly client: ReferenceWireClient
  readonly deviceId: string
  readonly deviceName: string
  readonly keypair: RemoteKeypair
}

export async function pairRemote(
  url: string,
  options: {
    readonly pairingCode: string
    readonly name: string
    readonly keypair?: RemoteKeypair
    readonly onPending?: (info: { readonly confirmCode: string; readonly expiresAt: number }) => void
    readonly hello?: Partial<Extract<ClientMessage, { type: "hello" }>>
    readonly approvalTimeoutMs?: number
  },
): Promise<PairedRemote> {
  const keypair = options.keypair ?? generateRemoteKeypair()
  const raw = await openRawRemote(url)
  try {
    const challenge = await raw.next()
    if (challenge.type === "remote.rejected") throw new RemoteRejectError(challenge.reason, raw.closeCode())
    if (challenge.type !== "remote.challenge") throw new Error(`Expected remote.challenge, got ${challenge.type}`)

    raw.send({
      type: "remote.pair",
      pairingCode: options.pairingCode,
      name: options.name,
      publicKey: keypair.publicKey,
      signature: signPayload(keypair.privateKey, `comet-pair-v1\n${challenge.serverId}\n${challenge.nonce}\n${normalizePairingCode(options.pairingCode)}`),
    })

    const pending = await raw.next()
    if (pending.type === "remote.rejected") {
      const code = await raw.waitClose().catch(() => raw.closeCode())
      throw new RemoteRejectError(pending.reason, code)
    }
    if (pending.type !== "remote.pair.pending") throw new Error(`Expected remote.pair.pending, got ${pending.type}`)

    const expected = deriveConfirmCode(challenge.serverId, challenge.nonce, options.pairingCode, keypair.publicKey)
    if (pending.confirmCode !== expected) {
      raw.close()
      throw new Error(`Confirmation code mismatch (server ${pending.confirmCode}, expected ${expected})`)
    }
    options.onPending?.({ confirmCode: pending.confirmCode, expiresAt: pending.expiresAt })

    const ready = await raw.next(options.approvalTimeoutMs ?? 60_000)
    if (ready.type === "remote.rejected") {
      const code = await raw.waitClose().catch(() => raw.closeCode())
      throw new RemoteRejectError(ready.reason, code)
    }
    if (ready.type !== "remote.ready") throw new Error(`Expected remote.ready, got ${ready.type}`)

    const client = await ReferenceWireClient.attach(raw.detach(), options.hello)
    return { client, deviceId: ready.deviceId, deviceName: ready.deviceName, keypair }
  } catch (error) {
    raw.close()
    throw error
  }
}

export async function connectRemote(
  url: string,
  options: {
    readonly deviceId: string
    readonly keypair: RemoteKeypair
    readonly hello?: Partial<Extract<ClientMessage, { type: "hello" }>>
  },
): Promise<ReferenceWireClient> {
  const raw = await openRawRemote(url)
  try {
    const challenge = await raw.next()
    if (challenge.type === "remote.rejected") {
      const code = await raw.waitClose().catch(() => raw.closeCode())
      throw new RemoteRejectError(challenge.reason, code)
    }
    if (challenge.type !== "remote.challenge") throw new Error(`Expected remote.challenge, got ${challenge.type}`)

    raw.send({
      type: "remote.auth",
      deviceId: options.deviceId,
      publicKey: options.keypair.publicKey,
      signature: signPayload(options.keypair.privateKey, `comet-auth-v1\n${challenge.serverId}\n${challenge.nonce}`),
    })

    const ready = await raw.next()
    if (ready.type === "remote.rejected") {
      const code = await raw.waitClose().catch(() => raw.closeCode())
      throw new RemoteRejectError(ready.reason, code)
    }
    if (ready.type !== "remote.ready") throw new Error(`Expected remote.ready, got ${ready.type}`)

    return await ReferenceWireClient.attach(raw.detach(), options.hello)
  } catch (error) {
    raw.close()
    throw error
  }
}
