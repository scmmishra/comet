import type { ThreadEvent } from "@comet/protocol"

type DeltaEvent = Extract<ThreadEvent, { kind: "text.delta" | "thought.delta" }>
export const isDelta = (event: ThreadEvent): event is DeltaEvent => event.kind === "text.delta" || event.kind === "thought.delta"
interface TabSlot { lastSentAt: number; pending?: DeltaEvent; timer?: ReturnType<typeof setTimeout> }

export class DeltaCoalescer {
  private readonly tabs = new Map<string, TabSlot>()
  constructor(private readonly emit: (tabId: string, event: ThreadEvent) => void, private readonly windowMs = 12, private readonly isFocused?: (tabId: string) => boolean, private readonly backgroundWindowMs = 250) {}

  push(tabId: string, event: ThreadEvent) {
    if (!isDelta(event)) { this.flush(tabId); return this.emit(tabId, event) }
    const slot = this.tabs.get(tabId) ?? (this.tabs.set(tabId, { lastSentAt: 0 }), this.tabs.get(tabId)!)
    const interval = !this.isFocused || this.isFocused(tabId) ? this.windowMs : this.backgroundWindowMs, now = Date.now()
    if (!slot.timer && !slot.pending && now - slot.lastSentAt >= interval) { slot.lastSentAt = now; return this.emit(tabId, event) }
    if (slot.pending && (slot.pending.kind !== event.kind || slot.pending.id !== event.id)) this.flush(tabId)
    slot.pending = slot.pending ? mergeDelta(slot.pending, event) : event
    if (!slot.timer) {
      slot.timer = setTimeout(() => { slot.timer = undefined; this.flush(tabId) }, Math.max(0, interval - (now - slot.lastSentAt)))
      slot.timer.unref?.()
    }
  }

  flush(tabId: string) {
    const slot = this.tabs.get(tabId)
    if (!slot) return
    clearTimeout(slot.timer); slot.timer = undefined
    if (!slot.pending) return
    const pending = slot.pending
    slot.pending = undefined; slot.lastSentAt = Date.now()
    this.emit(tabId, pending)
  }

  drop(tabId: string) { clearTimeout(this.tabs.get(tabId)?.timer); this.tabs.delete(tabId) }
  close() { for (const slot of this.tabs.values()) clearTimeout(slot.timer); this.tabs.clear() }
}

function mergeDelta(prev: DeltaEvent, next: DeltaEvent): DeltaEvent {
  if (prev.kind === "text.delta" && next.kind === "text.delta") return { kind: "text.delta", id: prev.id, delta: prev.delta + next.delta }
  const label = next.kind === "thought.delta" ? (next.label ?? (prev.kind === "thought.delta" ? prev.label : undefined)) : undefined
  return { kind: "thought.delta", id: prev.id, delta: prev.delta + next.delta, ...(label !== undefined ? { label } : {}) }
}
