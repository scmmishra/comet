import type { QueuedMessage, ThreadItem } from "@comet/protocol"
import type { Emit } from "./driver"

type UserItem = Extract<ThreadItem, { type: "user" }>

export class SteerBuffer {
  private readonly pending = new Map<string, UserItem>()
  private readonly acceptedIds = new Set<string>()

  constructor(private readonly emit: Emit, private readonly onUnsent?: (messages: readonly QueuedMessage[]) => void) {}

  get size() { return this.pending.size }
  get empty() { return this.pending.size === 0 }
  has = (id: string) => this.pending.has(id)
  get = (id: string) => this.pending.get(id)
  ids = () => [...this.pending.keys()]
  values = () => [...this.pending.values()]
  markAccepted = (id: string) => { if (this.pending.has(id)) this.acceptedIds.add(id) }
  isAccepted = (id: string) => this.acceptedIds.has(id)

  add(item: UserItem) {
    this.pending.set(item.id, item)
    this.emit({ kind: "item", item })
  }

  setWaiting(id: string) {
    const existing = this.pending.get(id)
    if (!existing || existing.waiting) return
    const updated: UserItem = { ...existing, waiting: true }
    this.pending.set(id, updated)
    this.emit({ kind: "item", item: updated })
  }

  private clearWaiting(item: UserItem) {
    if (!item.waiting) return
    const { waiting: _, ...clean } = item
    this.emit({ kind: "item", item: clean })
  }

  take(id: string, reemit = true): UserItem | undefined {
    const existing = this.pending.get(id)
    if (!existing) return undefined
    this.pending.delete(id)
    this.acceptedIds.delete(id)
    if (reemit) this.clearWaiting(existing)
    return existing
  }

  takeAll(): UserItem[] {
    const taken = [...this.pending.values()]
    this.clear()
    for (const item of taken) this.clearWaiting(item)
    return taken
  }

  lower() {
    if (!this.pending.size) return
    this.emit({ kind: "items.remove", ids: [...this.pending.keys()] })
    for (const item of this.pending.values()) this.emit({ kind: "item", item })
  }

  returnToQueue(predicate?: (item: UserItem) => boolean): UserItem[] {
    const entries = [...this.pending.values()].filter((i) => !predicate || predicate(i))
    if (!entries.length) return []
    for (const item of entries) { this.pending.delete(item.id); this.acceptedIds.delete(item.id) }
    this.emit({ kind: "items.remove", ids: entries.map((i) => i.id) })
    this.onUnsent?.(entries.map(({ id, text, images }) => ({ id, text, ...(images?.length ? { images } : {}) })))
    return entries
  }

  clear() { this.pending.clear(); this.acceptedIds.clear() }
}
