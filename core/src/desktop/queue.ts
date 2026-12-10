import type { ImageAttachment, QueuedMessage } from "@comet/protocol"
import type { LoopStore } from "../engine/store"
import { closedQueueOwner, keyedQueueOwner, tabQueueOwner, type WaitingMessage } from "./state"
import type { Store } from "./store"

/** The messages that wait in each tab for its turn to end, or for its worktree to be made. A stop, an error, a closed tab or a quit holds them until the user resumes. */
export class Queue {
  constructor(
    private readonly store: Store,
    private readonly loopStore: LoopStore,
  ) {}

  get(tabId: string): readonly WaitingMessage[] {
    return this.loopStore.getQueue(tabQueueOwner(tabId)).messages
  }

  held(tabId: string): boolean {
    return this.loopStore.isQueueHeld(tabQueueOwner(tabId))
  }

  has(tabId: string, id: string): boolean {
    return this.loopStore.hasQueueItem(tabQueueOwner(tabId), id)
  }

  /** Whether a message still waits in a tab, or in the queue the tab closed with. */
  keeps(tabId: string, id: string): boolean {
    return this.loopStore.hasQueueItem(tabQueueOwner(tabId), id) || this.loopStore.hasQueueItem(closedQueueOwner(tabId), id)
  }

  add(tabId: string, text: string, images: readonly ImageAttachment[], newWorktree: boolean) {
    this.set(tabId, [...this.get(tabId), waiting(text, images, newWorktree)])
  }

  /** Puts a message first whose thread starts in a new worktree, so it is saved while the worktree is made. */
  addFirst(tabId: string, text: string, images: readonly ImageAttachment[]): WaitingMessage {
    const message = waiting(text, images, true)
    this.putFirst(tabId, [message])
    return message
  }

  /** A tab is in the worktree made for its thread, so what waits there goes out in it. */
  worktreeMade(tabId: string) {
    if (!this.store.findTab(tabId)) return
    // Clearing `newWorktree` changes only internal persistence; the wire `queue` payload strips it.
    this.loopStore.clearQueueWorktreeFlag(tabQueueOwner(tabId))
  }

  /** Puts messages back that a turn ended without, before those that wait. */
  putFirst(tabId: string, messages: readonly QueuedMessage[]) {
    this.set(tabId, [...messages, ...this.get(tabId)])
  }

  /** Prepends messages onto a parked plugin key's queue directly in `LoopStore`. */
  putFirstKeyed(project: string, key: string, messages: readonly QueuedMessage[], hold?: boolean) {
    const owner = keyedQueueOwner(project, key)
    const existing = this.loopStore.getQueue(owner)
    const combined = [...messages, ...existing.messages]
    const queueHeld = (hold ?? existing.held) && combined.length > 0
    if (combined.length) this.loopStore.setQueue(owner, combined, queueHeld)
    else this.loopStore.deleteQueue(owner)
  }

  remove(tabId: string, id: string) {
    if (!this.store.findTab(tabId)) return
    const result = this.loopStore.removeQueueItem(tabQueueOwner(tabId), id)
    if (result === "empty") this.store.broadcastQueue(tabId, { messages: [], held: false })
    else if (result === "updated") this.store.broadcastQueue(tabId)
  }

  hold(tabId: string) {
    if (!this.store.findTab(tabId)) return
    if (this.loopStore.setQueueHeld(tabQueueOwner(tabId), true)) this.store.broadcastQueue(tabId)
  }

  release(tabId: string) {
    if (!this.store.findTab(tabId)) return
    if (this.loopStore.setQueueHeld(tabQueueOwner(tabId), false)) this.store.broadcastQueue(tabId)
  }

  /** Clears a tab's queue (e.g., when switching from an unkeyed tab thread to a plugin key after returning messages). */
  clear(tabId: string, broadcast = true) {
    const had = this.loopStore.deleteQueue(tabQueueOwner(tabId))
    if (broadcast && had) this.store.broadcastQueue(tabId, { messages: [], held: false })
  }

  /** Moves a closing tab's queue into its closed-tab slot (held). */
  moveToClosed(tabId: string) {
    this.loopStore.moveQueue(tabQueueOwner(tabId), closedQueueOwner(tabId), true)
  }

  /** Restores a reopened tab's queue from its closed-tab slot. */
  restoreFromClosed(tabId: string) {
    this.loopStore.moveQueue(closedQueueOwner(tabId), tabQueueOwner(tabId))
  }

  /** Drops an evicted closed tab's saved queue. */
  deleteClosed(tabId: string) {
    this.loopStore.deleteQueue(closedQueueOwner(tabId))
  }

  /** Parks a tab's queue under a plugin key (preserving held state unless `hold` is set). */
  moveToKey(tabId: string, project: string, key: string, hold?: boolean) {
    this.loopStore.moveQueue(tabQueueOwner(tabId), keyedQueueOwner(project, key), hold)
  }

  /** Moves a parked plugin key's queue into a tab. */
  restoreFromKey(project: string, key: string, tabId: string) {
    this.loopStore.moveQueue(keyedQueueOwner(project, key), tabQueueOwner(tabId))
  }

  /** The message to send next. There is none while the queue is held. */
  next(tabId: string): QueuedMessage | undefined {
    const { messages, held } = this.loopStore.getQueue(tabQueueOwner(tabId))
    return held ? undefined : messages[0]
  }

  private set(tabId: string, queue: readonly WaitingMessage[], held = this.held(tabId)) {
    if (!this.store.findTab(tabId)) return
    const owner = tabQueueOwner(tabId)
    const queueHeld = held && queue.length > 0
    if (queue.length) this.loopStore.setQueue(owner, queue, queueHeld)
    else this.loopStore.deleteQueue(owner)
    this.store.broadcastQueue(tabId, { messages: queue, held: queueHeld })
  }
}

const waiting = (text: string, images: readonly ImageAttachment[], newWorktree: boolean): WaitingMessage => ({
  id: crypto.randomUUID(),
  text,
  ...(images.length ? { images } : {}),
  ...(newWorktree ? { newWorktree } : {}),
})
