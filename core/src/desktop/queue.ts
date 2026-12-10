import type { ImageAttachment, QueuedMessage } from "@comet/protocol"
import type { LoopStore } from "../engine/store"
import { closedQueueOwner, keyedQueueOwner, tabQueueOwner, type WaitingMessage } from "./state"
import type { Store } from "./store"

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

  keeps(tabId: string, id: string): boolean {
    return this.loopStore.hasQueueItem(tabQueueOwner(tabId), id) || this.loopStore.hasQueueItem(closedQueueOwner(tabId), id)
  }

  add(tabId: string, text: string, images: readonly ImageAttachment[], newWorktree: boolean) {
    this.set(tabId, [...this.get(tabId), waiting(text, images, newWorktree)])
  }

  addFirst(tabId: string, text: string, images: readonly ImageAttachment[]): WaitingMessage {
    const message = waiting(text, images, true)
    this.putFirst(tabId, [message])
    return message
  }

  worktreeMade(tabId: string) {
    if (!this.store.findTab(tabId)) return
    this.loopStore.clearQueueWorktreeFlag(tabQueueOwner(tabId))
  }

  putFirst(tabId: string, messages: readonly QueuedMessage[]) {
    this.set(tabId, [...messages, ...this.get(tabId)])
  }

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

  clear(tabId: string, broadcast = true) {
    const had = this.loopStore.deleteQueue(tabQueueOwner(tabId))
    if (broadcast && had) this.store.broadcastQueue(tabId, { messages: [], held: false })
  }

  moveToClosed(tabId: string) {
    this.loopStore.moveQueue(tabQueueOwner(tabId), closedQueueOwner(tabId), true)
  }

  restoreFromClosed(tabId: string) {
    this.loopStore.moveQueue(closedQueueOwner(tabId), tabQueueOwner(tabId))
  }

  deleteClosed(tabId: string) {
    this.loopStore.deleteQueue(closedQueueOwner(tabId))
  }

  moveToKey(tabId: string, project: string, key: string, hold?: boolean) {
    this.loopStore.moveQueue(tabQueueOwner(tabId), keyedQueueOwner(project, key), hold)
  }

  restoreFromKey(project: string, key: string, tabId: string) {
    this.loopStore.moveQueue(keyedQueueOwner(project, key), tabQueueOwner(tabId))
  }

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
