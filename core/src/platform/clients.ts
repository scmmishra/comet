import type { CoreMessage } from "@comet/protocol"

type Send = (message: CoreMessage) => void
const SERVER_ERROR = 1011

export interface Socket {
  send(data: string | Uint8Array): number
  close(code: number, reason: string): void
}

export interface ClientHooks {
  prepare?(socket: Socket, message: CoreMessage): CoreMessage
  onMessage?(socket: Socket, message: CoreMessage, sendRaw: (data: string) => boolean): void
}

export class Clients {
  private readonly sockets = new Set<Socket>()

  constructor(private readonly hooks: ClientHooks = {}) {}

  add(socket: Socket) { this.sockets.add(socket) }
  remove(socket: Socket) { this.sockets.delete(socket) }
  closeAll(code: number, reason: string) {
    for (const socket of [...this.sockets]) {
      try { socket.close(code, reason) } catch {}
    }
    this.sockets.clear()
  }
  get size(): number { return this.sockets.size }

  readonly broadcast: Send = (message) => {
    let shared: string | undefined
    for (const socket of [...this.sockets]) {
      const prepared = this.hooks.prepare?.(socket, message) ?? message
      this.deliver(socket, prepared, prepared === message ? (shared ??= wireJson(message)) : wireJson(prepared))
    }
  }

  readonly broadcastBinary = (data: Uint8Array) => {
    for (const socket of [...this.sockets]) this.sendOrDrop(socket, data)
  }

  sendBinaryTo(targets: Iterable<Socket>, data: Uint8Array) {
    for (const socket of [...targets]) {
      if (this.sockets.has(socket)) this.sendOrDrop(socket, data)
    }
  }

  sendTo(targets: Iterable<Socket>, message: CoreMessage) {
    let shared: string | undefined
    for (const socket of [...targets]) {
      if (!this.sockets.has(socket)) continue
      const prepared = this.hooks.prepare?.(socket, message) ?? message
      this.deliver(socket, prepared, prepared === message ? (shared ??= wireJson(message)) : wireJson(prepared))
    }
  }

  replyBinaryTo(socket: Socket): (data: Uint8Array) => void {
    return (data) => { if (this.sockets.has(socket)) this.sendOrDrop(socket, data) }
  }

  replyTo(socket: Socket): Send {
    return (message) => {
      if (!this.sockets.has(socket)) return
      const prepared = this.hooks.prepare?.(socket, message) ?? message
      this.deliver(socket, prepared, wireJson(prepared))
    }
  }

  private sendOrDrop(socket: Socket, data: string | Uint8Array): boolean {
    if (socket.send(data) !== 0) return true
    socket.close(SERVER_ERROR, "A message from the core could not be sent.")
    this.sockets.delete(socket)
    return false
  }

  private deliver(socket: Socket, message: CoreMessage, data: string) {
    if (this.sendOrDrop(socket, data)) this.hooks.onMessage?.(socket, message, (followUp) => this.sendOrDrop(socket, followUp))
  }
}

export function wireJson(message: unknown): string {
  const data = JSON.stringify(message)
  if (!/\\ud[89a-f]/i.test(data)) return data
  return JSON.stringify(message, (_, value) => (typeof value === "string" && !value.isWellFormed() ? value.toWellFormed() : value))
}
