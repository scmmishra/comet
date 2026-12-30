import type { BackgroundTask, ThreadEvent, ThreadItem } from "@comet/protocol"
import type { RequestItem } from "../engine/requests"
import { upsert } from "../engine/turn-items"
import { SubagentList } from "./subagent-list"

// The store mirrors a turn's items only when it ends, so a client that connects mid-turn reads the rest from here.
export class LiveState {
  busy = false
  canStop = false
  private items: ThreadItem[] = []
  private readonly removed = new Set<string>()
  private background: readonly BackgroundTask[] = []
  private stopping?: ThreadEvent
  private retry?: ThreadEvent

  constructor(readonly subagents = new SubagentList()) {}

  /** Returns what the clients are to hear: the event, and what follows from it. */
  take(event: ThreadEvent): readonly ThreadEvent[] {
    switch (event.kind) {
      case "status": {
        const wasBusy = this.busy
        this.busy = event.busy
        this.canStop = event.canStop ?? event.busy
        this.stopping = undefined
        this.retry = undefined
        // An idle status may only change `canStop`, which ends no turn.
        if (wasBusy && !event.busy) {
          this.items = []
          this.removed.clear()
        }
        // A status that repeats busy mid-turn starts no turn.
        return event.busy && !wasBusy ? [event, ...this.subagents.newTurn()] : [event]
      }
      case "item":
        this.retry = undefined
        this.removed.delete(event.item.id)
        upsert(this.items, event.item)
        break
      case "text.delta":
        this.retry = undefined
        this.items = this.items.map((i) => (i.id === event.id && i.type === "text" ? { ...i, text: i.text + event.delta } : i))
        break
      case "thought.delta":
        this.retry = undefined
        this.items = this.items.map((i) => (i.id === event.id && i.type === "thinking" ? { ...i, text: (i.text ?? "") + event.delta, ...(event.label !== undefined ? { label: event.label } : {}) } : i))
        break
      case "items.remove": {
        const ids = new Set(event.ids)
        this.items = this.items.filter((i) => !ids.has(i.id))
        for (const id of ids) this.removed.add(id)
        break
      }
      case "subagent":
      case "subagent.meta":
      case "subagent.items":
      case "subagent.items.remove":
        return this.subagents.take(event)
      case "background":
        this.background = [...event.tasks]
        break
      case "stopping":
        this.stopping = event
        break
      case "retry":
        this.retry = event
        break
    }
    return [event]
  }

  get active(): boolean {
    return this.busy || this.canStop || this.items.length > 0 || this.subagents.size > 0 || this.background.length > 0 || this.stopping !== undefined
  }

  /** Whether a turn, a subagent or a background command runs, which ends with the session. */
  get working(): boolean { return this.busy || this.subagents.running || this.background.length > 0 }

  get isStopping(): boolean { return this.stopping !== undefined }
  /** Every request that waits for an answer. Those of delegated tasks that came during the turn are among them. */
  get openRequests(): RequestItem[] { return this.items.filter((i): i is RequestItem => (i.type === "permission" || i.type === "question") && !i.answered) }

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
    events.push(...this.subagents.catchUpEvents())
    if (this.background.length) events.push({ kind: "background", tasks: this.background })
    if (this.stopping) events.push(this.stopping)
    if (this.retry) events.push(this.retry)
    const emitted = new Set<string>()
    if (includeRequests) {
      for (const item of this.openRequests) {
        emitted.add(item.id)
        events.push({ kind: "item", item })
      }
    }
    const shown = includeRequests ? emitted : new Set(this.items.map((i) => i.id))
    for (const item of pendingHandoffs) if (!shown.has(item.id)) events.push({ kind: "item", item })
    return events
  }
}
