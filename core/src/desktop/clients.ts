import type { CoreMessage, ThreadItem, ThreadRow } from "@comet/protocol"
import { Clients, wireJson, type Socket } from "../platform/clients"
import { DeltaCoalescer, isDelta } from "./coalescer"
import { withoutPlanMode } from "./plan-mode"
import { ThreadRows } from "./thread-rows"

// A phone lays the whole reply out again for each delta, which takes it longer than the gap between two of them.
const REMOTE_DELTA_WINDOW_MS = 100

export class DesktopClients {
  private readonly rows = new Map<Socket, ThreadRows>()
  private readonly beforePlanMode = new WeakSet<Socket>()
  // The text each paired device has yet to get.
  private readonly held = new Map<Socket, DeltaCoalescer>()
  private readonly inner = new Clients({
    prepare: (socket, message) => { const prepared = this.rows.get(socket)?.prepare(message) ?? message; return this.knowsPlanMode(socket) ? prepared : withoutPlanMode(prepared) },
    onMessage: (socket, message, sendRaw) => { const after = this.rows.get(socket)?.after(message); if (after) sendRaw(wireJson(after)) },
  })
  add(socket: Socket, { planMode = true, remote = false }: { readonly planMode?: boolean; readonly remote?: boolean } = {}) {
    if (!planMode) this.beforePlanMode.add(socket)
    if (remote) this.held.set(socket, new DeltaCoalescer((tabId, event) => this.inner.sendTo([socket], { type: "session.event", tabId, event }), REMOTE_DELTA_WINDOW_MS))
    this.rows.set(socket, new ThreadRows()); this.inner.add(socket)
  }
  knowsPlanMode(socket: Socket) { return !this.beforePlanMode.has(socket) }
  remove(socket: Socket) { this.held.get(socket)?.close(); this.held.delete(socket); this.rows.delete(socket); this.inner.remove(socket) }
  closeAll(code: number, reason: string) { for (const held of this.held.values()) held.close(); this.held.clear(); this.rows.clear(); this.inner.closeAll(code, reason) }
  get empty() { return this.rows.size === 0 }
  get size() { return this.inner.size }
  readonly broadcast = (message: CoreMessage) => this.sendTo(this.rows.keys(), message)
  readonly broadcastBinary = (data: Uint8Array) => this.inner.broadcastBinary(data)
  sendTo(targets: Iterable<Socket>, message: CoreMessage) { this.inner.sendTo([...targets].filter((socket) => !this.hold(socket, message)), message) }
  sendBinaryTo(targets: Iterable<Socket>, data: Uint8Array) { this.inner.sendBinaryTo(targets, data) }
  replyTo(socket: Socket) { const reply = this.inner.replyTo(socket); return (message: CoreMessage) => { if (!this.hold(socket, message)) reply(message) } }
  replyBinaryTo(socket: Socket) { return this.inner.replyBinaryTo(socket) }
  seedRows(socket: Socket, tabId: string, items: readonly ThreadItem[]): readonly ThreadRow[] | undefined { return this.rows.get(socket)?.seedRows(tabId, items) }
  forget(tabId: string) { for (const held of this.held.values()) held.drop(tabId); for (const rows of this.rows.values()) rows.forget(tabId) }

  /** Whether the message is text that a paired device gets with the text after it. Any other message of the tab first sends what is held. */
  private hold(socket: Socket, message: CoreMessage): boolean {
    const held = this.held.get(socket)
    if (!held || !("tabId" in message) || !message.tabId) return false
    if (message.type === "session.event" && isDelta(message.event)) { held.push(message.tabId, message.event); return true }
    held.flush(message.tabId)
    return false
  }
}
