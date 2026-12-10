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

  add(socket: Socket) {
    this.sockets.add(socket)
  }

  remove(socket: Socket) {
    this.sockets.delete(socket)
  }

  readonly broadcast: Send = (message) => {
    let shared: string | undefined
    for (const socket of [...this.sockets]) {
      const prepared = this.hooks.prepare ? this.hooks.prepare(socket, message) : message
      const data = prepared === message ? (shared ??= wireJson(message)) : wireJson(prepared)
      this.deliver(socket, prepared, data)
    }
  }

  readonly broadcastBinary = (data: Uint8Array) => {
    for (const socket of [...this.sockets]) {
      if (!write(socket, data)) this.sockets.delete(socket)
    }
  }

  replyTo(socket: Socket): Send {
    return (message) => {
      if (!this.sockets.has(socket)) return
      const prepared = this.hooks.prepare ? this.hooks.prepare(socket, message) : message
      this.deliver(socket, prepared, wireJson(prepared))
    }
  }

  private deliver(socket: Socket, message: CoreMessage, data: string) {
    if (!write(socket, data)) {
      this.sockets.delete(socket)
      return
    }
    this.hooks.onMessage?.(socket, message, (followUp) => {
      if (write(socket, followUp)) return true
      this.sockets.delete(socket)
      return false
    })
  }
}

function write(socket: Socket, data: string | Uint8Array): boolean {
  if (socket.send(data) !== 0) return true
  socket.close(SERVER_ERROR, "A message from the core could not be sent.")
  return false
}

function hasLoneSurrogate(value: unknown): boolean {
  if (typeof value === "string") return !value.isWellFormed()
  if (!value || typeof value !== "object") return false
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) if (hasLoneSurrogate(value[i])) return true
    return false
  }
  for (const key of Object.keys(value)) {
    if (!key.isWellFormed() || hasLoneSurrogate((value as Record<string, unknown>)[key])) return true
  }
  return false
}

export function wireJson(message: unknown): string {
  const data = JSON.stringify(message)
  if (!data.includes("\\ud") || !hasLoneSurrogate(message)) return data
  return JSON.stringify(message, (_, value) => (typeof value === "string" && !value.isWellFormed() ? value.toWellFormed() : value))
}
