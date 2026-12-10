import type { ThreadEvent } from "@comet/protocol"

type DeltaEvent = Extract<ThreadEvent, { kind: "text.delta" | "thought.delta" }>

interface TabSlot {
  lastSentAt: number
  pending?: DeltaEvent
  timer?: ReturnType<typeof setTimeout>
}

/**
 * Coalesces rapid `text.delta` and `thought.delta` events per tab within `windowMs`.
 * Emits the first delta after an idle gap immediately (0 ms TTFT), batches subsequent deltas,
 * and flushes pending deltas before any non-delta event or different item delta.
 */
export class DeltaCoalescer {
  private readonly tabs = new Map<string, TabSlot>()

  constructor(
    private readonly emit: (tabId: string, event: ThreadEvent) => void,
    private readonly windowMs = 12,
    private readonly isFocused?: (tabId: string) => boolean,
    private readonly backgroundWindowMs = 250,
  ) {}

  private intervalFor(tabId: string): number {
    return !this.isFocused || this.isFocused(tabId) ? this.windowMs : this.backgroundWindowMs
  }

  push(tabId: string, event: ThreadEvent) {
    if (event.kind !== "text.delta" && event.kind !== "thought.delta") {
      this.flush(tabId)
      this.emit(tabId, event)
      return
    }
    let slot = this.tabs.get(tabId)
    if (!slot) {
      slot = { lastSentAt: 0 }
      this.tabs.set(tabId, slot)
    }
    const interval = this.intervalFor(tabId)
    const now = Date.now()
    if (!slot.timer && !slot.pending && now - slot.lastSentAt >= interval) {
      slot.lastSentAt = now
      this.emit(tabId, event)
      return
    }
    if (slot.pending && (slot.pending.kind !== event.kind || slot.pending.id !== event.id)) {
      this.flush(tabId)
    }
    slot.pending = slot.pending ? mergeDelta(slot.pending, event) : event
    if (!slot.timer) {
      const wait = Math.max(0, interval - (now - slot.lastSentAt))
      slot.timer = setTimeout(() => {
        slot.timer = undefined
        this.flush(tabId)
      }, wait)
      slot.timer.unref?.()
    }
  }

  flush(tabId: string) {
    const slot = this.tabs.get(tabId)
    if (!slot) return
    if (slot.timer) {
      clearTimeout(slot.timer)
      slot.timer = undefined
    }
    const pending = slot.pending
    if (!pending) return
    slot.pending = undefined
    slot.lastSentAt = Date.now()
    this.emit(tabId, pending)
  }

  drop(tabId: string) {
    const slot = this.tabs.get(tabId)
    if (slot?.timer) clearTimeout(slot.timer)
    this.tabs.delete(tabId)
  }

  close() {
    for (const slot of this.tabs.values()) {
      if (slot.timer) clearTimeout(slot.timer)
    }
    this.tabs.clear()
  }
}

function mergeDelta(prev: DeltaEvent, next: DeltaEvent): DeltaEvent {
  if (prev.kind === "text.delta" && next.kind === "text.delta") {
    return { kind: "text.delta", id: prev.id, delta: prev.delta + next.delta }
  }
  const label = next.kind === "thought.delta" ? (next.label ?? (prev.kind === "thought.delta" ? prev.label : undefined)) : undefined
  return {
    kind: "thought.delta",
    id: prev.id,
    delta: prev.delta + next.delta,
    ...(label !== undefined ? { label } : {}),
  }
}
