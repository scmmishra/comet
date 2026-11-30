import type { ImageAttachment, QueuedMessage } from "@comet/protocol"
import type { Store } from "./store"

/** The messages that wait in each tab for its turn to end. A stop or an error holds them until the user resumes. */
export class Queue {
  constructor(private readonly store: Store) {}

  get(tabId: string): readonly QueuedMessage[] {
    return this.store.thread(tabId).queue ?? []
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

  /** Takes the next message off the queue, unless the queue is held. */
  take(tabId: string): QueuedMessage | undefined {
    const [next, ...rest] = this.get(tabId)
    if (!next || this.store.thread(tabId).queueHeld) return undefined
    this.set(tabId, rest)
    return next
  }

  private set(tabId: string, queue: readonly QueuedMessage[], held = this.store.thread(tabId).queueHeld ?? false) {
    this.store.updateThread(tabId, { queue, queueHeld: held && queue.length > 0 })
  }
}
