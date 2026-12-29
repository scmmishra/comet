import { encodeDeflatedFrame, type CoreMessage } from "@comet/protocol"

type Send = (message: CoreMessage) => void
const SERVER_ERROR = 1011
// A smaller message fits in one packet of the Tailscale link (1,280 bytes) as it is.
const DEFLATE_MIN_LENGTH = 1024

// The size of a deflated message tells whether two parts of it are alike. So a type that can hold a secret Comet keeps,
// such as a pairing code, a sign-in link or a plugin's settings, must never be here. A new type stays out until it is added.
const DEFLATED_TYPES: ReadonlySet<CoreMessage["type"]> = new Set([
  "session.history", "session.older", "session.event", "session.rows", "session.rows.patch", "subagent.loaded",
  "review", "file", "files.listed", "asset",
])

export interface Socket {
  send(data: string | Uint8Array): number
  close(code: number, reason: string): void
}

export interface ClientHooks {
  prepare?(socket: Socket, message: CoreMessage): CoreMessage
  onMessage?(socket: Socket, message: CoreMessage, send: (message: CoreMessage) => boolean): void
}

export class Clients {
  private readonly sockets = new Set<Socket>()
  private readonly readsDeflated = new WeakSet<Socket>()

  constructor(private readonly hooks: ClientHooks = {}) {}

  add(socket: Socket, { deflated = false }: { readonly deflated?: boolean } = {}) { if (deflated) this.readsDeflated.add(socket); this.sockets.add(socket) }
  remove(socket: Socket) { this.sockets.delete(socket) }
  closeAll(code: number, reason: string) {
    for (const socket of [...this.sockets]) {
      try { socket.close(code, reason) } catch {}
    }
    this.sockets.clear()
  }
  get size(): number { return this.sockets.size }

  readonly broadcast: Send = (message) => this.sendTo(this.sockets, message)
  readonly broadcastBinary = (data: Uint8Array) => this.sendBinaryTo(this.sockets, data)

  sendBinaryTo(targets: Iterable<Socket>, data: Uint8Array) {
    for (const socket of [...targets]) {
      if (this.sockets.has(socket)) this.sendOrDrop(socket, data)
    }
  }

  sendTo(targets: Iterable<Socket>, message: CoreMessage) {
    let shared: Outgoing | undefined
    for (const socket of [...targets]) {
      if (!this.sockets.has(socket)) continue
      const prepared = this.hooks.prepare?.(socket, message) ?? message
      this.deliver(socket, prepared === message ? (shared ??= new Outgoing(message)) : new Outgoing(prepared))
    }
  }

  replyBinaryTo(socket: Socket): (data: Uint8Array) => void {
    return (data) => { if (this.sockets.has(socket)) this.sendOrDrop(socket, data) }
  }

  replyTo(socket: Socket): Send {
    return (message) => {
      if (!this.sockets.has(socket)) return
      this.deliver(socket, new Outgoing(this.hooks.prepare?.(socket, message) ?? message))
    }
  }

  private sendOrDrop(socket: Socket, data: string | Uint8Array): boolean {
    if (socket.send(data) !== 0) return true
    socket.close(SERVER_ERROR, "A message from the core could not be sent.")
    this.sockets.delete(socket)
    return false
  }

  private sendMessage(socket: Socket, outgoing: Outgoing): boolean {
    return this.sendOrDrop(socket, this.readsDeflated.has(socket) ? outgoing.deflated : outgoing.json)
  }

  private deliver(socket: Socket, outgoing: Outgoing) {
    if (this.sendMessage(socket, outgoing)) this.hooks.onMessage?.(socket, outgoing.message, (followUp) => this.sendMessage(socket, new Outgoing(followUp)))
  }
}

class Outgoing {
  readonly json: string
  private frame: string | Uint8Array | undefined

  constructor(readonly message: CoreMessage) { this.json = wireJson(message) }

  /** The same frame for every client that reads deflated ones, made once. */
  get deflated(): string | Uint8Array { return (this.frame ??= this.deflate()) }

  private deflate(): string | Uint8Array {
    if (this.json.length < DEFLATE_MIN_LENGTH || !DEFLATED_TYPES.has(this.message.type)) return this.json
    const bytes = Buffer.from(this.json)
    return encodeDeflatedFrame({ size: bytes.byteLength, data: Bun.deflateSync(bytes) })
  }
}

function wireJson(message: CoreMessage): string {
  const data = JSON.stringify(message)
  if (!/\\ud[89a-f]/i.test(data)) return data
  return JSON.stringify(message, (_, value) => (typeof value === "string" && !value.isWellFormed() ? value.toWellFormed() : value))
}
