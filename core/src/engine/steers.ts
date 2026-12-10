import type { QueuedMessage, ThreadItem } from "@comet/protocol"
import type { Emit } from "./driver"

type UserItem = Extract<ThreadItem, { type: "user" }>

/**
 * Shared Engine buffer tracking steered user messages sent mid-turn before a driver absorbs or loses them.
 * Preserves insertion order for lowering, clean re-emission on acceptance, and rollback to Queue on interrupt/close.
 */
export class SteerBuffer {
  private readonly pending = new Map<string, UserItem>()
  private readonly acceptedIds = new Set<string>()

  constructor(
    private readonly emit: Emit,
    private readonly onUnsent?: (messages: readonly QueuedMessage[]) => void,
  ) {}

  get size(): number {
    return this.pending.size
  }

  get empty(): boolean {
    return this.pending.size === 0
  }

  has(id: string): boolean {
    return this.pending.has(id)
  }

  get(id: string): UserItem | undefined {
    return this.pending.get(id)
  }

  ids(): string[] {
    return [...this.pending.keys()]
  }

  values(): UserItem[] {
    return [...this.pending.values()]
  }

  /** Tracks and emits a new steered user item into the thread. */
  add(item: UserItem) {
    this.pending.set(item.id, item)
    this.emit({ kind: "item", item })
  }

  /** Marks a buffered steer as accepted by the underlying driver protocol (e.g. `turn/steer` reply). */
  markAccepted(id: string) {
    if (this.pending.has(id)) this.acceptedIds.add(id)
  }

  isAccepted(id: string): boolean {
    return this.acceptedIds.has(id)
  }

  /** Marks a steer as waiting for the next reply/turn and re-emits it with `waiting: true`. */
  setWaiting(id: string) {
    const existing = this.pending.get(id)
    if (!existing || existing.waiting) return
    const updated: UserItem = { ...existing, waiting: true }
    this.pending.set(id, updated)
    this.emit({ kind: "item", item: updated })
  }

  /** Marks one buffered steer as taken by the model, clearing any `waiting` state and re-emitting cleanly if needed. */
  take(id: string, reemit = true): UserItem | undefined {
    const existing = this.pending.get(id)
    if (!existing) return undefined
    this.pending.delete(id)
    this.acceptedIds.delete(id)
    if (reemit && existing.waiting) {
      const { waiting: _, ...clean } = existing
      this.emit({ kind: "item", item: clean })
    }
    return existing
  }

  /** Marks all buffered steers as taken in insertion order. */
  takeAll(): UserItem[] {
    const taken = [...this.pending.values()]
    this.pending.clear()
    this.acceptedIds.clear()
    for (const item of taken) {
      if (!item.waiting) continue
      const { waiting: _, ...clean } = item
      this.emit({ kind: "item", item: clean })
    }
    return taken
  }

  /** Moves pending steers below newly finished reply items while preserving insertion order. */
  lower() {
    if (!this.pending.size) return
    this.emit({ kind: "items.remove", ids: [...this.pending.keys()] })
    for (const item of this.pending.values()) this.emit({ kind: "item", item })
  }

  /** Removes unconsumed steers (optionally filtered) from the thread and hands them back to the queue. */
  returnToQueue(predicate?: (item: UserItem) => boolean): UserItem[] {
    const entries = [...this.pending.values()].filter((item) => (predicate ? predicate(item) : true))
    if (!entries.length) return []
    for (const item of entries) {
      this.pending.delete(item.id)
      this.acceptedIds.delete(item.id)
    }
    this.emit({ kind: "items.remove", ids: entries.map((item) => item.id) })
    this.onUnsent?.(entries.map(({ id, text, images }) => ({ id, text, ...(images?.length ? { images } : {}) })))
    return entries
  }

  clear() {
    this.pending.clear()
    this.acceptedIds.clear()
  }
}
