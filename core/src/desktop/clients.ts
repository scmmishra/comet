import type { CoreMessage } from "@comet/protocol"
import { Clients, wireJson, type Socket } from "../platform/clients"
import { ThreadRows } from "./thread-rows"

/**
 * Desktop client wrapper adding per-socket `ThreadRows` state on top of the UI-agnostic `Clients` transport.
 * Each client keeps its own laid-out rows so a unicast transcript never mutates another client's row diff state.
 */
export class DesktopClients {
  private readonly rows = new Map<Socket, ThreadRows>()
  private readonly inner: Clients

  constructor() {
    this.inner = new Clients({
      prepare: (socket, message) => this.rows.get(socket)?.prepare(message) ?? message,
      onMessage: (socket, message, sendRaw) => {
        const rows = this.rows.get(socket)
        const after = rows?.after(message)
        if (after) sendRaw(wireJson(after))
      },
    })
  }

  add(socket: Socket) {
    this.rows.set(socket, new ThreadRows())
    this.inner.add(socket)
  }

  remove(socket: Socket) {
    this.rows.delete(socket)
    this.inner.remove(socket)
  }

  readonly broadcast = (message: CoreMessage) => {
    this.inner.broadcast(message)
  }

  readonly broadcastBinary = (data: Uint8Array) => {
    this.inner.broadcastBinary(data)
  }

  replyTo(socket: Socket) {
    return this.inner.replyTo(socket)
  }

  /** Forgets a closed tab's thread rows across connected desktop clients. */
  forget(tabId: string) {
    for (const rows of this.rows.values()) rows.forget(tabId)
  }
}
