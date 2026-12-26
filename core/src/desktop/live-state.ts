import type { BackgroundTask, Subagent, ThreadEvent, ThreadItem } from "@comet/protocol"

type Retry = Omit<Extract<ThreadEvent, { kind: "retry" }>, "kind">
type Stopping = Omit<Extract<ThreadEvent, { kind: "stopping" }>, "kind">

const upsert = (list: ThreadItem[], item: ThreadItem) => {
  const at = list.findIndex((i) => i.id === item.id)
  if (at < 0) list.push(item)
  else list[at] = item
}

// The store mirrors a turn's items only when it ends, so a client that connects mid-turn reads the rest from here.
export class LiveState {
  busy = false
  canStop = false
  private items: ThreadItem[] = []
  private readonly removed = new Set<string>()
  private readonly subagents = new Map<string, Subagent>()
  private background: readonly BackgroundTask[] = []
  private stopping?: Stopping
  private retry?: Retry

  take(event: ThreadEvent) {
    switch (event.kind) {
      case "status": {
        const wasBusy = this.busy
        this.busy = event.busy
        this.canStop = event.canStop ?? event.busy
        this.stopping = undefined
        this.retry = undefined
        // A status that repeats busy mid-turn must keep the turn's finished subagents. Only a new turn drops them.
        if (event.busy && !wasBusy) {
          for (const [id, s] of this.subagents) if (s.status !== "running") this.subagents.delete(id)
        }
        // An idle status may only change `canStop`, which ends no turn.
        if (wasBusy && !event.busy) {
          this.items = []
          this.removed.clear()
        }
        return
      }
      case "item":
        this.retry = undefined
        this.removed.delete(event.item.id)
        upsert(this.items, event.item)
        return
      case "text.delta":
        this.retry = undefined
        this.items = this.items.map((i) => (i.id === event.id && i.type === "text" ? { ...i, text: i.text + event.delta } : i))
        return
      case "thought.delta":
        this.retry = undefined
        this.items = this.items.map((i) => (i.id === event.id && i.type === "thinking" ? { ...i, text: (i.text ?? "") + event.delta, ...(event.label !== undefined ? { label: event.label } : {}) } : i))
        return
      case "items.remove": {
        const ids = new Set(event.ids)
        this.items = this.items.filter((i) => !ids.has(i.id))
        for (const id of ids) this.removed.add(id)
        return
      }
      case "subagent":
        this.subagents.set(event.subagent.id, event.subagent)
        return
      case "subagent.meta":
        this.subagents.set(event.subagent.id, { ...event.subagent, items: this.subagents.get(event.subagent.id)?.items ?? [] })
        return
      case "subagent.items": {
        const existing = this.subagents.get(event.id)
        if (!existing) return
        const items = [...existing.items]
        for (const item of event.items) upsert(items, item)
        this.subagents.set(event.id, { ...existing, items, ...(event.toolUses !== undefined ? { toolUses: event.toolUses } : {}) })
        return
      }
      case "subagent.items.remove": {
        const existing = this.subagents.get(event.id)
        if (!existing) return
        const ids = new Set(event.ids)
        this.subagents.set(event.id, { ...existing, items: existing.items.filter((i) => !ids.has(i.id)) })
        return
      }
      case "background":
        this.background = [...event.tasks]
        return
      case "stopping":
        this.stopping = { since: event.since, unresponsive: event.unresponsive }
        return
      case "retry":
        this.retry = { attempt: event.attempt, ...(event.maxRetries !== undefined ? { maxRetries: event.maxRetries } : {}), delayMs: event.delayMs, error: event.error }
        return
    }
  }

  get active(): boolean {
    return this.busy || this.canStop || this.items.length > 0 || this.subagents.size > 0 || this.background.length > 0 || this.stopping !== undefined
  }

  hasRunningSubagents(): boolean {
    for (const s of this.subagents.values()) if (s.status === "running") return true
    return false
  }

  itemIds(): ReadonlySet<string> { return new Set(this.items.map((i) => i.id)) }

  mergeItems(persisted: readonly ThreadItem[]): ThreadItem[] {
    if (!this.items.length && !this.removed.size) return [...persisted]
    const merged = persisted.filter((i) => !this.removed.has(i.id))
    // A live item new to the store goes after the live item before it, so an answered request the store
    // already holds keeps its place ahead of the text that followed it.
    this.items.forEach((item, idx) => {
      const found = merged.findIndex((i) => i.id === item.id)
      if (found >= 0) { merged[found] = item; return }
      for (let before = idx - 1; before >= 0; before--) {
        const at = merged.findIndex((i) => i.id === this.items[before]!.id)
        if (at >= 0) { merged.splice(at + 1, 0, item); return }
      }
      merged.push(item)
    })
    return merged
  }

  catchUpEvents(pendingHandoffs: readonly ThreadItem[], includeRequests = false): ThreadEvent[] {
    const events: ThreadEvent[] = []
    if (this.busy || this.canStop) events.push({ kind: "status", busy: this.busy, ...(this.canStop ? { canStop: true } : {}) })
    for (const subagent of this.subagents.values()) events.push({ kind: "subagent", subagent })
    if (this.background.length) events.push({ kind: "background", tasks: this.background })
    if (this.stopping) events.push({ kind: "stopping", ...this.stopping })
    if (this.retry) events.push({ kind: "retry", ...this.retry })
    const emitted = new Set<string>()
    if (includeRequests) {
      for (const item of this.items) {
        if ((item.type === "permission" || item.type === "question") && !item.answered) {
          emitted.add(item.id)
          events.push({ kind: "item", item })
        }
      }
    }
    const shown = includeRequests ? emitted : new Set(this.items.map((i) => i.id))
    for (const item of pendingHandoffs) if (!shown.has(item.id)) events.push({ kind: "item", item })
    return events
  }
}
