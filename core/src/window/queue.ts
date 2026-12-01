import type { ImageAttachment, QueuedMessage } from "@comet/protocol"
import type { Store } from "./store"

/** The messages that wait in each tab for its turn to end. A stop, an error, a closed tab or a quit holds them until the user resumes. */
export class Queue {
  constructor(private readonly store: Store) {}

  get(tabId: string): readonly QueuedMessage[] {
    return this.store.thread(tabId).queue ?? []
  }

  has(tabId: string, id: string): boolean {
    return this.get(tabId).some((message) => message.id === id)
  }

  add(tabId: string, text: string, images: readonly ImageAttachment[]) {
    this.set(tabId, [...this.get(tabId), { id: crypto.randomUUID(), text, ...(images.length ? { images } : {}) }])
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
    this.store.updateThread(tabId, { queue, queueHeld: held && queue.length > 0 })
  }
}
