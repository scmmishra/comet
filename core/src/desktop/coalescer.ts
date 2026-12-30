import type { ThreadEvent } from "@comet/protocol"

type DeltaEvent = Extract<ThreadEvent, { kind: "text.delta" | "thought.delta" }>
/** The text a subagent writes now: the length last sent, and the newer copy that waits. */
interface Writing { readonly item: string; readonly length: number; held?: ThreadEvent | undefined; timer?: ReturnType<typeof setTimeout> }
interface TabSlot { lastSentAt: number; pending?: DeltaEvent; timer?: ReturnType<typeof setTimeout>; readonly writing: Map<string, Writing> }

// A subagent's text goes out whole, so a copy for each piece would cost the square of its length.
// The next copy waits until the text is this much longer, or has not grown for this long.
const COPY_GROWTH = 1.1, COPY_PAUSE_MS = 2_000

export class DeltaCoalescer {
  private readonly tabs = new Map<string, TabSlot>()
  constructor(private readonly emit: (tabId: string, event: ThreadEvent) => void, private readonly windowMs = 12, private readonly isFocused?: (tabId: string) => boolean, private readonly backgroundWindowMs = 250, private readonly copyPauseMs = COPY_PAUSE_MS) {}

  push(tabId: string, event: ThreadEvent) {
    const slot = this.tabs.get(tabId) ?? (this.tabs.set(tabId, { lastSentAt: 0, writing: new Map() }), this.tabs.get(tabId)!)
    if (event.kind !== "text.delta" && event.kind !== "thought.delta") {
      if (this.holdsCopy(tabId, slot, event)) return
      this.flushDelta(tabId); return this.emit(tabId, event)
    }
    const interval = !this.isFocused || this.isFocused(tabId) ? this.windowMs : this.backgroundWindowMs, now = Date.now()
    if (!slot.timer && !slot.pending && now - slot.lastSentAt >= interval) { slot.lastSentAt = now; return this.emit(tabId, event) }
    if (slot.pending && (slot.pending.kind !== event.kind || slot.pending.id !== event.id)) this.flushDelta(tabId)
    slot.pending = slot.pending ? mergeDelta(slot.pending, event) : event
    if (!slot.timer) {
      slot.timer = setTimeout(() => { slot.timer = undefined; this.flushDelta(tabId) }, Math.max(0, interval - (now - slot.lastSentAt)))
      slot.timer.unref?.()
    }
  }

  /** Sends all that waits. A tab does so before it leaves its thread, so nothing of that thread comes later. */
  flush(tabId: string) {
    this.flushDelta(tabId)
    const writing = this.tabs.get(tabId)?.writing
    for (const { held, timer } of writing?.values() ?? []) { clearTimeout(timer); if (held) this.emit(tabId, held) }
    writing?.clear()
  }

  private flushDelta(tabId: string) {
    const slot = this.tabs.get(tabId)
    if (!slot) return
    clearTimeout(slot.timer); slot.timer = undefined
    if (!slot.pending) return
    const pending = slot.pending
    slot.pending = undefined; slot.lastSentAt = Date.now()
    this.emit(tabId, pending)
  }

  /** Any other event about the subagent first sends the copy that waits, so a removed item never comes back. */
  private holdsCopy(tabId: string, slot: TabSlot, event: ThreadEvent): boolean {
    const id = "subagent" in event ? event.subagent.id : event.kind === "subagent.items" || event.kind === "subagent.items.remove" ? event.id : undefined
    if (id === undefined) return false
    const last = slot.writing.get(id), text = growingText(event), same = last?.item === text?.id
    clearTimeout(last?.timer)
    const sendHeld = () => { if (last?.held && this.tabs.get(tabId) === slot) this.emit(tabId, last.held); if (last) last.held = undefined }
    if (last && text && same && text.length < last.length * COPY_GROWTH) {
      last.held = event
      last.timer = setTimeout(sendHeld, this.copyPauseMs)
      last.timer.unref?.()
      return true
    }
    if (!same) sendHeld()
    if (text) slot.writing.set(id, { item: text.id, length: text.length }); else slot.writing.delete(id)
    return false
  }

  drop(tabId: string) { clearTimeout(this.tabs.get(tabId)?.timer); this.tabs.delete(tabId) }
  close() { for (const slot of this.tabs.values()) clearTimeout(slot.timer); this.tabs.clear() }
}

function mergeDelta(prev: DeltaEvent, next: DeltaEvent): DeltaEvent {
  if (prev.kind === "text.delta" && next.kind === "text.delta") return { kind: "text.delta", id: prev.id, delta: prev.delta + next.delta }
  const label = next.kind === "thought.delta" ? (next.label ?? (prev.kind === "thought.delta" ? prev.label : undefined)) : undefined
  return { kind: "thought.delta", id: prev.id, delta: prev.delta + next.delta, ...(label !== undefined ? { label } : {}) }
}

function growingText(event: ThreadEvent): { readonly id: string; readonly length: number } | undefined {
  const item = event.kind === "subagent.items" && event.items.length === 1 ? event.items[0] : undefined
  // Thinking never says that it is done.
  return item?.type === "thinking" || (item?.type === "text" && !item.done) ? { id: item.id, length: item.text?.length ?? 0 } : undefined
}
