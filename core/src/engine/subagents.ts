import type { Subagent, SubagentMeta, ThreadItem } from "@comet/protocol"
import type { Emit } from "./driver"

const toMeta = ({ items: _, ...meta }: Subagent): SubagentMeta => meta

interface TrackedSubagent {
  subagent: Subagent
  readonly items: Map<string, ThreadItem>
  readonly tools: Set<string>
  itemsDirty: boolean
}

export interface OpenSubagent {
  readonly description: string
  readonly type?: string
  readonly agent?: Subagent["agent"]
  readonly model?: string
  readonly background: boolean
  readonly prompt?: string
  readonly startedAt?: number
}

/**
 * Shared Engine state tracker for native subagents across drivers.
 * Owns canonical subagent snapshots, tool counting, item updates/removals, reopening, and close/stop cleanup.
 */
export class SubagentTracker {
  private readonly tracked = new Map<string, TrackedSubagent>()

  constructor(private readonly emit: Emit) {}

  has(id: string): boolean {
    return this.tracked.has(id)
  }

  get(id: string): Subagent | undefined {
    const entry = this.tracked.get(id)
    if (!entry) return undefined
    if (entry.itemsDirty) {
      entry.subagent = { ...entry.subagent, items: [...entry.items.values()] }
      entry.itemsDirty = false
    }
    return entry.subagent
  }

  get running(): boolean {
    for (const entry of this.tracked.values()) {
      if (entry.subagent.status === "running") return true
    }
    return false
  }

  /** Registers and emits a newly started subagent. No-ops if `id` is already tracked. */
  open(id: string, initial: OpenSubagent): Subagent {
    const existing = this.tracked.get(id)
    if (existing) return existing.subagent
    const subagent: Subagent = {
      id,
      description: initial.description,
      ...(initial.type ? { type: initial.type } : {}),
      ...(initial.agent ? { agent: initial.agent } : {}),
      ...(initial.model ? { model: initial.model } : {}),
      status: "running",
      background: initial.background,
      startedAt: initial.startedAt ?? Date.now(),
      ...(initial.prompt ? { prompt: initial.prompt } : {}),
      toolUses: 0,
      items: [],
    }
    this.tracked.set(id, { subagent, items: new Map(), tools: new Set(), itemsDirty: false })
    this.emit({ kind: "subagent.meta", subagent: toMeta(subagent) })
    return subagent
  }

  /** Marks an existing subagent running again (dropping `endedAt`), e.g. when resumed. */
  reopen(id: string, change: Partial<Omit<Subagent, "id">> = {}): boolean {
    const entry = this.tracked.get(id)
    if (!entry) return false
    const { endedAt: _, ...open } = entry.subagent
    entry.subagent = { ...open, status: "running", ...change }
    this.emit({ kind: "subagent.meta", subagent: toMeta(entry.subagent) })
    return true
  }

  /** Applies metadata/progress changes and emits the updated subagent metadata. */
  update(id: string, change: Partial<Omit<Subagent, "id">>): boolean {
    const entry = this.tracked.get(id)
    if (!entry) return false
    entry.subagent = { ...entry.subagent, ...change }
    this.emit({ kind: "subagent.meta", subagent: toMeta(entry.subagent) })
    return true
  }

  /** Upserts items for a subagent incrementally, optionally counting distinct tool items toward `toolUses`. */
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

  /** Replaces a subagent's snapshot items, emitting removals and reference-changed items incrementally. */
  syncItems(id: string, items: readonly ThreadItem[]): boolean {
    const entry = this.tracked.get(id)
    if (!entry) return false
    const nextIds = new Set(items.map((item) => item.id))
    const removed: string[] = []
    for (const itemId of entry.items.keys()) {
      if (!nextIds.has(itemId)) removed.push(itemId)
    }
    if (removed.length) {
      for (const itemId of removed) {
        entry.items.delete(itemId)
        entry.tools.delete(itemId)
      }
      this.emit({ kind: "subagent.items.remove", id, ids: removed })
    }
    const changed: ThreadItem[] = []
    for (const item of items) {
      if (entry.items.get(item.id) !== item) {
        changed.push(item)
        entry.items.set(item.id, item)
        if (item.type === "tool") entry.tools.add(item.id)
      }
    }
    const toolUses = entry.tools.size
    if (!removed.length && !changed.length) return false
    entry.itemsDirty = true
    entry.subagent = { ...entry.subagent, toolUses }
    if (changed.length) this.emit({ kind: "subagent.items", id, items: changed, toolUses })
    return true
  }

  /** Removes items by id from a subagent incrementally if any existed. */
  removeItems(id: string, ids: readonly string[]): boolean {
    const entry = this.tracked.get(id)
    if (!entry || !ids.length) return false
    const removed: string[] = []
    for (const itemId of ids) {
      if (entry.items.delete(itemId)) {
        entry.tools.delete(itemId)
        removed.push(itemId)
      }
    }
    if (!removed.length) return false
    entry.itemsDirty = true
    this.emit({ kind: "subagent.items.remove", id, ids: removed })
    return true
  }

  /** Marks a subagent ended (`completed`, `failed`, or `stopped`), preserving its first `endedAt`. */
  end(
    id: string,
    status: Exclude<Subagent["status"], "running">,
    endedAt = Date.now(),
    extra: { readonly summary?: string; readonly toolUses?: number } = {},
  ): boolean {
    const entry = this.tracked.get(id)
    if (!entry) return false
    return this.update(id, {
      status,
      endedAt: entry.subagent.endedAt ?? endedAt,
      ...(extra.summary !== undefined ? { summary: extra.summary } : {}),
      ...(extra.toolUses !== undefined ? { toolUses: extra.toolUses } : {}),
    })
  }

  /** Marks all still-running subagents as stopped and clears tracking (used when a session/process shuts down). */
  stopRunning(now = Date.now()) {
    for (const entry of this.tracked.values()) {
      if (entry.subagent.status === "running") {
        entry.subagent = { ...entry.subagent, status: "stopped", endedAt: now }
        this.emit({ kind: "subagent.meta", subagent: toMeta(entry.subagent) })
      }
    }
    this.tracked.clear()
  }
}
