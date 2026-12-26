import type { Subagent, SubagentMeta, ThreadItem } from "@comet/protocol"
import type { Emit } from "./driver"

const beforeEnd = ({ endedAt: _, summary: __, ...rest }: SubagentMeta): SubagentMeta => rest

/** `items` and `tools` hold the ids of its items, and of those that are tool calls. */
interface TrackedSubagent { subagent: SubagentMeta; readonly items: Set<string>; readonly tools: Set<string> }

export interface OpenSubagent {
  readonly description: string; readonly type?: string; readonly model?: string
  readonly background: boolean; readonly prompt?: string; readonly startedAt?: number
}

type SubagentChange = Partial<Omit<SubagentMeta, "id">>

export class SubagentTracker {
  private readonly tracked = new Map<string, TrackedSubagent>()
  constructor(private readonly emit: Emit) {}

  has = (id: string) => this.tracked.has(id)
  get running() { return [...this.tracked.values()].some((e) => e.subagent.status === "running") }

  get = (id: string) => this.tracked.get(id)?.subagent

  private patch(entry: TrackedSubagent, next: SubagentMeta) {
    entry.subagent = next
    this.emit({ kind: "subagent.meta", subagent: next })
  }

  /** Takes up a subagent of an earlier session. It shows once it is reopened. */
  restore({ items, ...subagent }: Subagent): TrackedSubagent {
    const entry = { subagent, items: new Set(items.map(({ id }) => id)), tools: new Set(items.flatMap(({ type, id }) => (type === "tool" ? [id] : []))) }
    this.tracked.set(subagent.id, entry)
    return entry
  }

  open(id: string, { type, model, prompt, startedAt = Date.now(), ...initial }: OpenSubagent) {
    if (this.has(id)) return
    const entry = this.restore({ id, ...initial, status: "running", startedAt, toolUses: 0, items: [], ...(type ? { type } : {}), ...(model ? { model } : {}), ...(prompt ? { prompt } : {}) })
    this.patch(entry, entry.subagent)
  }

  reopen(id: string, change: SubagentChange = {}) {
    const entry = this.tracked.get(id)
    if (!entry) return
    // The summary of one that still runs tells of its progress, not of how it ended.
    this.patch(entry, { ...(entry.subagent.status === "running" ? entry.subagent : beforeEnd(entry.subagent)), status: "running", ...change })
  }

  /** Says what it waits for the user to answer, or that it waits for nothing. */
  ask(id: string, words: string | undefined) {
    const entry = this.tracked.get(id)
    if (!entry || entry.subagent.asks === words) return
    const { asks: _, ...rest } = entry.subagent
    this.patch(entry, { ...rest, ...(words !== undefined ? { asks: words } : {}) })
  }

  update(id: string, change: SubagentChange) {
    const entry = this.tracked.get(id)
    if (entry) this.patch(entry, { ...entry.subagent, ...change })
  }

  addItems(id: string, items: readonly ThreadItem[], countTools = false) {
    const entry = this.tracked.get(id)
    if (!entry || !items.length) return
    for (const item of items) {
      entry.items.add(item.id)
      if (countTools && item.type === "tool") entry.tools.add(item.id)
    }
    const counted = countTools ? { toolUses: entry.tools.size } : {}
    entry.subagent = { ...entry.subagent, ...counted }
    this.emit({ kind: "subagent.items", id, items: [...items], ...counted })
  }

  removeItems(id: string, ids: readonly string[]) {
    const entry = this.tracked.get(id), removed = entry ? ids.filter((item) => entry.items.delete(item)) : []
    for (const item of removed) entry!.tools.delete(item)
    if (removed.length) this.emit({ kind: "subagent.items.remove", id, ids: removed })
  }

  end(id: string, status: Exclude<Subagent["status"], "running">, endedAt = Date.now(), extra: Pick<SubagentChange, "summary" | "toolUses"> = {}) {
    this.update(id, { status, endedAt: this.get(id)?.endedAt ?? endedAt, ...extra })
  }

  stopRunning(now = Date.now()) {
    for (const entry of this.tracked.values()) if (entry.subagent.status === "running") this.patch(entry, { ...entry.subagent, status: "stopped", endedAt: now })
    this.tracked.clear()
  }
}
