import type { ImageAttachment, QueuedMessage } from "@comet/protocol"
import type { LoopStore } from "../engine/store"
import { keyedId, type WaitingMessage } from "./state"
import type { Store } from "./store"

/** The messages that wait in each tab for its turn to end, or for its worktree to be made. A stop, an error, a closed tab or a quit holds them until the user resumes. */
export class Queue {
  constructor(
    private readonly store: Store,
    private readonly loopStore: LoopStore,
  ) {}

  get(tabId: string): readonly WaitingMessage[] {
    return this.store.thread(tabId).queue ?? []
  }

  has(tabId: string, id: string): boolean {
    return this.get(tabId).some((message) => message.id === id)
  }

  /** Whether a message still waits in a tab, or in the thread the tab closed with. */
  keeps(tabId: string, id: string): boolean {
    const closed = this.store.saved.closed.find(({ tab }) => tab.id === tabId)?.thread?.queue ?? []
    return [...this.get(tabId), ...closed].some((message) => message.id === id)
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
    this.set(tabId, this.get(tabId).map(({ newWorktree: _, ...message }) => message))
  }

  /** Puts messages back that a turn ended without, before those that wait. */
  putFirst(tabId: string, messages: readonly QueuedMessage[]) {
    this.set(tabId, [...messages, ...this.get(tabId)])
  }

  remove(tabId: string, id: string) {
    this.set(tabId, this.get(tabId).filter((message) => message.id !== id))
  }

  hold(tabId: string) {
    if (this.get(tabId).length) this.set(tabId, this.get(tabId), true)
  }

  release(tabId: string) {
    this.set(tabId, this.get(tabId), false)
  }

  /** The message to send next. There is none while the queue is held. */
  next(tabId: string): QueuedMessage | undefined {
    return this.store.thread(tabId).queueHeld ? undefined : this.get(tabId)[0]
  }

  private set(tabId: string, queue: readonly QueuedMessage[], held = this.store.thread(tabId).queueHeld ?? false) {
    const queueHeld = held && queue.length > 0
    this.store.updateThread(tabId, { queue, queueHeld })
    const tab = this.store.findTab(tabId)
    if (!tab) return
    const key = this.store.threadKeyOf(tabId)
    const ownerId = key ? keyedId(tab.project, key) : `tab:${tabId}`
    if (queue.length) this.loopStore.setQueue(ownerId, queue, queueHeld)
    else this.loopStore.deleteQueue(ownerId)
  }
}

const waiting = (text: string, images: readonly ImageAttachment[], newWorktree: boolean): WaitingMessage => ({
  id: crypto.randomUUID(),
  text,
  ...(images.length ? { images } : {}),
  ...(newWorktree ? { newWorktree } : {}),
})
