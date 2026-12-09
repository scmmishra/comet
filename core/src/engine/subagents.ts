import type { Subagent, ThreadItem } from "@comet/protocol"
import type { Emit } from "./driver"

interface TrackedSubagent {
  subagent: Subagent
  readonly items: Map<string, ThreadItem>
  readonly tools: Set<string>
}

export interface OpenSubagent {
  readonly description: string
  readonly type?: string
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
    return this.tracked.get(id)?.subagent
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
      status: "running",
      background: initial.background,
      startedAt: initial.startedAt ?? Date.now(),
      ...(initial.prompt ? { prompt: initial.prompt } : {}),
      toolUses: 0,
      items: [],
    }
    this.tracked.set(id, { subagent, items: new Map(), tools: new Set() })
    this.emit({ kind: "subagent", subagent })
    return subagent
  }

  /** Marks an existing subagent running again (dropping `endedAt`), e.g. when resumed. */
  reopen(id: string, change: Partial<Omit<Subagent, "id">> = {}): boolean {
    const entry = this.tracked.get(id)
    if (!entry) return false
    const { endedAt: _, ...open } = entry.subagent
    entry.subagent = { ...open, status: "running", ...change }
    this.emit({ kind: "subagent", subagent: entry.subagent })
    return true
  }

  /** Applies metadata/progress changes and emits the updated subagent. */
  update(id: string, change: Partial<Omit<Subagent, "id">>): boolean {
    const entry = this.tracked.get(id)
    if (!entry) return false
    entry.subagent = { ...entry.subagent, ...change }
    this.emit({ kind: "subagent", subagent: entry.subagent })
    return true
  }

  /** Upserts items for a subagent, optionally counting distinct completed/open tool items toward `toolUses`. */
  addItems(id: string, items: readonly ThreadItem[], countTools = false): boolean {
    const entry = this.tracked.get(id)
    if (!entry || !items.length) return false
    for (const item of items) {
      entry.items.set(item.id, item)
      if (countTools && item.type === "tool") entry.tools.add(item.id)
    }
    return this.update(id, {
      items: [...entry.items.values()],
      ...(countTools ? { toolUses: entry.tools.size } : {}),
    })
  }

  /** Removes items by id from a subagent and emits the updated snapshot if any existed. */
  removeItems(id: string, ids: readonly string[]): boolean {
    const entry = this.tracked.get(id)
    if (!entry || !ids.length) return false
    let removed = false
    for (const itemId of ids) {
      if (entry.items.delete(itemId)) removed = true
    }
    if (!removed) return false
    return this.update(id, { items: [...entry.items.values()] })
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
        this.emit({ kind: "subagent", subagent: entry.subagent })
      }
    }
    this.tracked.clear()
  }
}
