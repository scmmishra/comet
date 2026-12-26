import type { Subagent, SubagentMeta, ThreadItem } from "@comet/protocol"
import type { Emit } from "./driver"

const toMeta = ({ items: _, ...meta }: Subagent): SubagentMeta => meta

const beforeEnd = ({ endedAt: _, summary: __, ...rest }: Subagent): Subagent => rest

interface TrackedSubagent { subagent: Subagent; readonly items: Map<string, ThreadItem>; readonly tools: Set<string>; itemsDirty: boolean }

export interface OpenSubagent {
  readonly description: string; readonly type?: string; readonly model?: string
  readonly background: boolean; readonly prompt?: string; readonly startedAt?: number
}

export class SubagentTracker {
  private readonly tracked = new Map<string, TrackedSubagent>()
  constructor(private readonly emit: Emit) {}

  has = (id: string) => this.tracked.has(id)
  get running() { return [...this.tracked.values()].some((e) => e.subagent.status === "running") }

  get(id: string): Subagent | undefined {
    const entry = this.tracked.get(id)
    if (!entry) return undefined
    if (entry.itemsDirty) { entry.subagent = { ...entry.subagent, items: [...entry.items.values()] }; entry.itemsDirty = false }
    return entry.subagent
  }

  private patch(entry: TrackedSubagent, next: Subagent) {
    entry.subagent = next
    this.emit({ kind: "subagent.meta", subagent: toMeta(next) })
  }

  /** Takes up a subagent of an earlier session. It shows once it is reopened. */
  restore(subagent: Subagent) {
    this.tracked.set(subagent.id, { subagent, items: new Map(subagent.items.map((item) => [item.id, item])), tools: new Set(subagent.items.flatMap((item) => (item.type === "tool" ? [item.id] : []))), itemsDirty: false })
  }

  open(id: string, initial: OpenSubagent): Subagent {
    const existing = this.tracked.get(id)
    if (existing) return existing.subagent
    const subagent: Subagent = {
      id, description: initial.description, status: "running", background: initial.background,
      startedAt: initial.startedAt ?? Date.now(), toolUses: 0, items: [],
      ...(initial.type ? { type: initial.type } : {}),
      ...(initial.model ? { model: initial.model } : {}),
      ...(initial.prompt ? { prompt: initial.prompt } : {}),
    }
    const entry: TrackedSubagent = { subagent, items: new Map(), tools: new Set(), itemsDirty: false }
    this.tracked.set(id, entry)
    this.patch(entry, subagent)
    return subagent
  }

  reopen(id: string, change: Partial<Omit<Subagent, "id">> = {}): boolean {
    const entry = this.tracked.get(id)
    if (!entry) return false
    // The summary of one that still runs tells of its progress, not of how it ended.
    const open = entry.subagent.status === "running" ? entry.subagent : beforeEnd(entry.subagent)
    this.patch(entry, { ...open, status: "running", ...change })
    return true
  }

  /** Says what it waits for the user to answer, or that it waits for nothing. */
  ask(id: string, words: string | undefined) {
    const entry = this.tracked.get(id)
    if (!entry || entry.subagent.asks === words) return
    const { asks: _, ...rest } = entry.subagent
    this.patch(entry, { ...rest, ...(words !== undefined ? { asks: words } : {}) })
  }

  update(id: string, change: Partial<Omit<Subagent, "id">>): boolean {
    const entry = this.tracked.get(id)
    if (!entry) return false
    this.patch(entry, { ...entry.subagent, ...change })
    return true
  }

  addItems(id: string, items: readonly ThreadItem[], countTools = false): boolean {
    const entry = this.tracked.get(id)
    if (!entry || !items.length) return false
    for (const item of items) {
      entry.items.set(item.id, item)
      if (countTools && item.type === "tool") entry.tools.add(item.id)
    }
    const toolUses = countTools ? entry.tools.size : undefined
    entry.itemsDirty = true
    if (toolUses !== undefined) entry.subagent = { ...entry.subagent, toolUses }
    this.emit({ kind: "subagent.items", id, items: [...items], ...(toolUses !== undefined ? { toolUses } : {}) })
    return true
  }

  removeItems(id: string, ids: readonly string[]): boolean {
    const entry = this.tracked.get(id)
    if (!entry || !ids.length) return false
    const removed = ids.filter((itemId) => entry.items.delete(itemId) && (entry.tools.delete(itemId), true))
    if (!removed.length) return false
    entry.itemsDirty = true
    this.emit({ kind: "subagent.items.remove", id, ids: removed })
    return true
  }

  end(id: string, status: Exclude<Subagent["status"], "running">, endedAt = Date.now(), extra: { readonly summary?: string; readonly toolUses?: number } = {}): boolean {
    const entry = this.tracked.get(id)
    return entry ? this.update(id, { status, endedAt: entry.subagent.endedAt ?? endedAt, ...(extra.summary !== undefined ? { summary: extra.summary } : {}), ...(extra.toolUses !== undefined ? { toolUses: extra.toolUses } : {}) }) : false
  }

  stopRunning(now = Date.now()) {
    for (const entry of this.tracked.values()) if (entry.subagent.status === "running") this.patch(entry, { ...entry.subagent, status: "stopped", endedAt: now })
    this.tracked.clear()
  }
}
