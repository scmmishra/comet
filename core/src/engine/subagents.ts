import type { Subagent, SubagentMeta, ThreadItem } from "@comet/protocol"
import type { Emit } from "./driver"

const toMeta = ({ items: _, ...meta }: Subagent): SubagentMeta => meta

interface TrackedSubagent { subagent: Subagent; readonly items: Map<string, ThreadItem>; readonly tools: Set<string>; itemsDirty: boolean }

export interface OpenSubagent {
  readonly description: string; readonly type?: string; readonly agent?: Subagent["agent"]; readonly model?: string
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

  open(id: string, initial: OpenSubagent): Subagent {
    const existing = this.tracked.get(id)
    if (existing) return existing.subagent
    const subagent: Subagent = {
      id, description: initial.description, status: "running", background: initial.background,
      startedAt: initial.startedAt ?? Date.now(), toolUses: 0, items: [],
      ...(initial.type ? { type: initial.type } : {}),
      ...(initial.agent ? { agent: initial.agent } : {}),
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
    const { endedAt: _, ...open } = entry.subagent
    this.patch(entry, { ...open, status: "running", ...change })
    return true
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
