import {
  deriveConfirmCode, formatRemoteWsUrl, generateDeviceKeypair, normalizePairingCode, parsePairingUri,
  signAuthChallenge, signPairChallenge, type ClientMessage, type DeviceKeypair, type RemoteClientMessage, type RemoteServerMessage,
} from "@comet/protocol"
import { ReferenceWireClient } from "./client"

export { deriveConfirmCode, formatRemoteWsUrl, generateDeviceKeypair as generateRemoteKeypair, normalizePairingCode, parsePairingUri, type DeviceKeypair as RemoteKeypair }
export class RemoteConnectError extends Error {}
export class RemoteRejectError extends Error {
  constructor(message: string, readonly closeCode?: number) { super(message) }
}

export async function openRawRemote(url: string) {
  const ws = new WebSocket(url), queue: RemoteServerMessage[] = []
  let closed = false, closeCode: number | undefined, waiter: (() => void) | undefined
  const wake = () => { const fn = waiter; waiter = undefined; fn?.() }
  // Attach handlers before awaiting "open" so an immediate server `remote.challenge` frame is never dropped.
  ws.onmessage = (e) => { if (typeof e.data === "string") { queue.push(JSON.parse(e.data) as RemoteServerMessage); wake() } }
  ws.onclose = (e) => { closed = true; closeCode = e.code; wake() }
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => { ws.removeEventListener("open", onOpen); ws.removeEventListener("error", onError) }
    const onOpen = () => { cleanup(); resolve() }
    const onError = () => { cleanup(); reject(new RemoteConnectError(`Failed to connect WebSocket to ${url}`)) }
    ws.addEventListener("open", onOpen)
    ws.addEventListener("error", onError)
  })
  const next = async (timeoutMs = 8_000): Promise<RemoteServerMessage> => {
    for (const deadline = Date.now() + timeoutMs; queue.length === 0; ) {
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
  const waitClose = async (timeoutMs = 5_000): Promise<number> => {
    for (const deadline = Date.now() + timeoutMs; !closed && Date.now() < deadline; ) await Bun.sleep(10)
    if (!closed) throw new Error("Timed out waiting for remote WebSocket close.")
    return closeCode!
  }
  return { ws, send: (m: RemoteClientMessage) => ws.send(JSON.stringify(m)), next, waitClose, detach: () => { ws.onmessage = null; ws.onclose = null; return ws }, close: () => ws.close(), closeCode: () => closeCode }
}

async function expectMsg<T extends RemoteServerMessage["type"]>(
  raw: Awaited<ReturnType<typeof openRawRemote>>, type: T, timeoutMs?: number,
): Promise<Extract<RemoteServerMessage, { type: T }>> {
  const msg = await raw.next(timeoutMs)
  if (msg.type === "remote.rejected") throw new RemoteRejectError(msg.reason, await raw.waitClose().catch(() => raw.closeCode()))
  if (msg.type !== type) throw new Error(`Expected ${type}, got ${msg.type}`)
  return msg as Extract<RemoteServerMessage, { type: T }>
}

export async function pairRemote(url: string, options: {
  readonly pairingCode: string; readonly name: string; readonly keypair?: DeviceKeypair
  readonly onPending?: (info: { readonly confirmCode: string; readonly expiresAt: number }) => void
  readonly hello?: Partial<Extract<ClientMessage, { type: "hello" }>>; readonly approvalTimeoutMs?: number
}) {
  const keypair = options.keypair ?? generateDeviceKeypair(), raw = await openRawRemote(url)
  try {
    const ch = await expectMsg(raw, "remote.challenge")
    raw.send({ type: "remote.pair", pairingCode: options.pairingCode, name: options.name, publicKey: keypair.publicKey, signature: signPairChallenge(keypair.privateKey, ch.serverId, ch.nonce, options.pairingCode) })
    const pending = await expectMsg(raw, "remote.pair.pending"), expected = deriveConfirmCode(ch.serverId, ch.nonce, options.pairingCode, keypair.publicKey)
    if (pending.confirmCode !== expected) throw new Error(`Confirmation code mismatch (server ${pending.confirmCode}, expected ${expected})`)
    options.onPending?.({ confirmCode: pending.confirmCode, expiresAt: pending.expiresAt })
    const ready = await expectMsg(raw, "remote.ready", options.approvalTimeoutMs ?? 60_000)
    return { client: await ReferenceWireClient.attach(raw.detach(), options.hello), deviceId: ready.deviceId, deviceName: ready.deviceName, keypair }
  } catch (error) { raw.close(); throw error }
}

export async function connectRemote(url: string, options: {
  readonly deviceId: string; readonly keypair: DeviceKeypair; readonly hello?: Partial<Extract<ClientMessage, { type: "hello" }>>
}): Promise<ReferenceWireClient> {
  const raw = await openRawRemote(url)
  try {
    const ch = await expectMsg(raw, "remote.challenge")
    raw.send({ type: "remote.auth", deviceId: options.deviceId, publicKey: options.keypair.publicKey, signature: signAuthChallenge(options.keypair.privateKey, ch.serverId, ch.nonce) })
    await expectMsg(raw, "remote.ready")
    return await ReferenceWireClient.attach(raw.detach(), options.hello)
  } catch (error) { raw.close(); throw error }
}
