import type { CoreMessage, ThreadItem, ThreadRow } from "@comet/protocol"
import { Clients, wireJson, type Socket } from "../platform/clients"
import { ThreadRows } from "./thread-rows"

export class DesktopClients {
  private readonly rows = new Map<Socket, ThreadRows>()
  private readonly inner = new Clients({
    prepare: (socket, message) => this.rows.get(socket)?.prepare(message) ?? message,
    onMessage: (socket, message, sendRaw) => { const after = this.rows.get(socket)?.after(message); if (after) sendRaw(wireJson(after)) },
  })
  add(socket: Socket) { this.rows.set(socket, new ThreadRows()); this.inner.add(socket) }
  remove(socket: Socket) { this.rows.delete(socket); this.inner.remove(socket) }
  closeAll(code: number, reason: string) { this.rows.clear(); this.inner.closeAll(code, reason) }
  get empty() { return this.rows.size === 0 }
  get size() { return this.inner.size }
  readonly broadcast = (message: CoreMessage) => this.inner.broadcast(message)
  readonly broadcastBinary = (data: Uint8Array) => this.inner.broadcastBinary(data)
  sendTo(targets: Iterable<Socket>, message: CoreMessage) { this.inner.sendTo(targets, message) }
  sendBinaryTo(targets: Iterable<Socket>, data: Uint8Array) { this.inner.sendBinaryTo(targets, data) }
  replyTo(socket: Socket) { return this.inner.replyTo(socket) }
  replyBinaryTo(socket: Socket) { return this.inner.replyBinaryTo(socket) }
  seedRows(socket: Socket, tabId: string, items: readonly ThreadItem[]): readonly ThreadRow[] | undefined { return this.rows.get(socket)?.seedRows(tabId, items) }
  forget(tabId: string) { for (const rows of this.rows.values()) rows.forget(tabId) }
}
