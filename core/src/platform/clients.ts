import type { CoreMessage } from "@comet/protocol"

type Send = (message: CoreMessage) => void

/** The WebSocket close code for a server that cannot go on. */
const SERVER_ERROR = 1011

/** A connected client, as the core writes to it. */
export interface Socket {
  /** 0 when the message is dropped. */
  send(data: string | Uint8Array): number
  close(code: number, reason: string): void
}

export interface ClientHooks {
  /** Transforms an outbound message per socket before JSON encoding; returning `message` unchanged shares serialization across sockets. */
  prepare?(socket: Socket, message: CoreMessage): CoreMessage
  /** Called immediately after delivering `message` to `socket`, allowing UI-specific adapters to append derived frames. */
  onMessage?(socket: Socket, message: CoreMessage, sendRaw: (data: string) => boolean): void
}

/**
 * UI-agnostic WebSocket client registry. Serializes messages, enforces backpressure termination on dropped frames,
 * and broadcasts binary payloads (such as PTY frames) without any coupling to desktop tabs or `ThreadRows`.
 */
export class Clients {
  private readonly sockets = new Set<Socket>()

  constructor(private readonly hooks: ClientHooks = {}) {}

  add(socket: Socket) {
    this.sockets.add(socket)
  }

  remove(socket: Socket) {
    this.sockets.delete(socket)
  }

  /** Sends a formatted CoreMessage to every client. */
  readonly broadcast: Send = (message) => {
    let shared: string | undefined
    for (const socket of [...this.sockets]) {
      const prepared = this.hooks.prepare ? this.hooks.prepare(socket, message) : message
      const data = prepared === message ? (shared ??= wireJson(message)) : wireJson(prepared)
      this.deliver(socket, prepared, data)
    }
  }

  /** Sends raw binary bytes to every connected client. */
  readonly broadcastBinary = (data: Uint8Array) => {
    for (const socket of [...this.sockets]) {
      if (!write(socket, data)) this.sockets.delete(socket)
    }
  }

  /** Sends to one client. */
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

/**
 * Sends to one client. A client that misses a message shows something the core does not hold, so a dropped
 * message ends its link, and the client shows why.
 */
function write(socket: Socket, data: string | Uint8Array): boolean {
  if (socket.send(data) !== 0) return true
  socket.close(SERVER_ERROR, "A message from the core could not be sent.")
  return false
}

/**
 * True when `value` contains any string with a lone UTF-16 surrogate.
 * In Bun/JSC, `isWellFormed()` is O(1) for 8-bit (ASCII/Latin-1) strings, so checking the object graph
 * when serialized JSON happens to contain a literal `\ud` avoids a redundant `JSON.stringify` pass.
 */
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

/**
 * A message as JSON the client can read. The client rejects JSON that holds half of a surrogate pair, and drops the
 * whole message. Comet cuts its own text whole, but an agent can send text with half of one, so such text gets a
 * replacement character. JSON.stringify writes half a pair as `\ud800`..`\udfff`, so we only re-encode when the
 * serialized string contains `\ud` AND the payload actually contains a non-well-formed UTF-16 string.
 */
export function wireJson(message: unknown): string {
  const data = JSON.stringify(message)
  if (!data.includes("\\ud") || !hasLoneSurrogate(message)) return data
  return JSON.stringify(message, (_, value) => (typeof value === "string" && !value.isWellFormed() ? value.toWellFormed() : value))
}
