import type { QueuedMessage, ThreadItem } from "@comet/protocol"
import type { Emit } from "./driver"

type UserItem = Extract<ThreadItem, { type: "user" }>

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

  add(item: UserItem) {
    this.pending.set(item.id, item)
    this.emit({ kind: "item", item })
  }

  markAccepted(id: string) {
    if (this.pending.has(id)) this.acceptedIds.add(id)
  }

  isAccepted(id: string): boolean {
    return this.acceptedIds.has(id)
  }

  setWaiting(id: string) {
    const existing = this.pending.get(id)
    if (!existing || existing.waiting) return
    const updated: UserItem = { ...existing, waiting: true }
    this.pending.set(id, updated)
    this.emit({ kind: "item", item: updated })
  }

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

  lower() {
    if (!this.pending.size) return
    this.emit({ kind: "items.remove", ids: [...this.pending.keys()] })
    for (const item of this.pending.values()) this.emit({ kind: "item", item })
  }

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
