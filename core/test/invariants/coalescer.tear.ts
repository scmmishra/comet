import { assert, choice, expect, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import type { ThreadEvent, ThreadItem } from "@comet/protocol"
import { DeltaCoalescer } from "../../src/desktop/coalescer"

const TABS = ["tab-a", "tab-b", "tab-c"] as const
type Tab = (typeof TABS)[number]
const BACKGROUND_WINDOW_MS = 250

type Act =
  | { op: "text" | "thought"; tab: Tab; fresh: boolean; label: boolean }
  | { op: "end"; tab: Tab }
  | { op: "remove"; tab: Tab; index: number }
  | { op: "status"; tab: Tab; busy: boolean }
  | { op: "flush"; tab: Tab }
  | { op: "focus"; tab: Tab | null }
  | { op: "wait"; ms: number }

interface Reduced { items: ThreadItem[]; busy: boolean; nonDeltas: ThreadEvent[] }

// What a client does with the events it gets.
function reduce(tab: Reduced, event: ThreadEvent) {
  if (event.kind === "text.delta" || event.kind === "thought.delta") {
    const at = tab.items.findIndex((i) => i.id === event.id)
    const cur = tab.items[at]
    if (event.kind === "text.delta" && cur?.type === "text") tab.items[at] = { ...cur, text: cur.text + event.delta }
    if (event.kind === "thought.delta" && cur?.type === "thinking") tab.items[at] = { ...cur, text: (cur.text ?? "") + event.delta, ...(event.label !== undefined ? { label: event.label } : {}) }
    return
  }
  tab.nonDeltas.push(event)
  if (event.kind === "item") {
    const at = tab.items.findIndex((i) => i.id === event.item.id)
    if (at >= 0) tab.items[at] = event.item
    else tab.items.push(event.item)
  } else if (event.kind === "items.remove") {
    const gone = new Set(event.ids)
    tab.items = tab.items.filter((i) => !gone.has(i.id))
  } else if (event.kind === "status") tab.busy = event.busy
}

const empty = (): Reduced => ({ items: [], busy: false, nonDeltas: [] })

class CoalescerWorld {
  // `raw` gets every event as the agent sent it, `seen` what the coalescer passed on.
  readonly raw = new Map<Tab, Reduced>(TABS.map((t) => [t, empty()]))
  readonly seen = new Map<Tab, Reduced>(TABS.map((t) => [t, empty()]))
  readonly coalescer = new DeltaCoalescer((tab, event) => reduce(this.seen.get(tab as Tab)!, event), 12, (tab) => tab === this.focused, BACKGROUND_WINDOW_MS)
  readonly openText = new Map<Tab, string>()
  readonly openThought = new Map<Tab, string>()
  focused: Tab | null = null
  private nextId = 1

  private push(tab: Tab, event: ThreadEvent) {
    reduce(this.raw.get(tab)!, event)
    this.coalescer.push(tab, event)
  }

  perform(a: Exclude<Act, { op: "wait" }>) {
    const n = this.nextId++
    switch (a.op) {
      case "text": {
        let id = this.openText.get(a.tab)
        if (!id || a.fresh) {
          id = `txt-${n}`
          this.openText.set(a.tab, id)
          this.push(a.tab, { kind: "item", item: { type: "text", id, text: "", done: false } })
        }
        return this.push(a.tab, { kind: "text.delta", id, delta: `w${n} ` })
      }
      case "thought": {
        let id = this.openThought.get(a.tab)
        if (!id || a.fresh) {
          id = `th-${n}`
          this.openThought.set(a.tab, id)
          this.push(a.tab, { kind: "item", item: { type: "thinking", id, text: "", kind: "thought", label: "Thinking" } })
        }
        return this.push(a.tab, { kind: "thought.delta", id, delta: `t${n} `, ...(a.label ? { label: `Phase ${n}` } : {}) })
      }
      case "end": {
        const id = this.openText.get(a.tab)
        if (!id) return this.push(a.tab, { kind: "item", item: { type: "tool", id: `tool-${n}`, name: "Read", summary: "a.ts", kind: "read", label: "Read a.ts" } })
        this.openText.delete(a.tab)
        const text = this.raw.get(a.tab)!.items.find((i) => i.id === id)
        return this.push(a.tab, { kind: "item", item: { type: "text", id, text: text?.type === "text" ? text.text : "", done: true, at: n } })
      }
      case "remove": return this.push(a.tab, { kind: "items.remove", ids: [this.raw.get(a.tab)!.items[a.index]?.id ?? `missing-${n}`] })
      case "status": return this.push(a.tab, { kind: "status", busy: a.busy })
      case "flush": return this.coalescer.flush(a.tab)
      case "focus": this.focused = a.tab; return
    }
  }
}

const caughtUp = (world: CoalescerWorld, tab: Tab, name: string) => expect(world.seen.get(tab)!.items, name).toEqual(world.raw.get(tab)!.items)

const coalescerHost = host<CoalescerWorld, Act, null, Record<string, number>>({
  clock: "virtual",
  open: () => new CoalescerWorld(),
  async act(world, a, ctx) {
    if (a.op !== "wait") {
      world.perform(a)
      if (a.op === "flush") caughtUp(world, a.tab, "flush-catches-up")
      return null
    }
    await ctx.clock!.advanceMs(a.ms)
    // No tab holds a delta back longer than the background window.
    if (a.ms >= BACKGROUND_WINDOW_MS) for (const tab of TABS) caughtUp(world, tab, "timer-catches-up")
    return null
  },
  observe: (world) => Object.fromEntries(TABS.map((t) => [t, world.raw.get(t)!.items.length])),
  close: (world) => world.coalescer.close(),
})

export default test<Act, undefined, { coalescer: typeof coalescerHost }>({
  id: "delta-coalescer",
  description: "DeltaCoalescer delays only deltas, keeps every other event in order, and keeps tabs apart",
  maxSteps: 60,
  hosts: { coalescer: coalescerHost },
  choices(w): Choice<Act>[] {
    const world = w.apps.coalescer
    const out: Choice<Act>[] = [
      generated<Act>("wait", g.object({ op: "wait", ms: g.element([1, 6, 12, 100, BACKGROUND_WINDOW_MS]) }), 2),
      generated<Act>("focus", g.object({ op: "focus", tab: g.element([...TABS, null]) }), 1),
    ]
    for (const tab of TABS) {
      const items = world.raw.get(tab)!.items.length
      out.push(
        generated<Act>("text", g.object({ op: "text", tab, fresh: g.bool(), label: false }), 3),
        generated<Act>("thought", g.object({ op: "thought", tab, fresh: g.bool(), label: g.bool() }), 2),
        choice<Act>({ op: "end", tab }, 1),
        generated<Act>("remove", g.object({ op: "remove", tab, index: items ? g.int(0, items - 1) : g.constant(-1) }), 1),
        generated<Act>("status", g.object({ op: "status", tab, busy: g.bool() }), 1),
        choice<Act>({ op: "flush", tab }, 1),
      )
    }
    return out
  },
  act(w, a) {
    w.hosts.coalescer.send(a)
  },
  check(w) {
    const world = w.apps.coalescer
    for (const tab of TABS) {
      const raw = world.raw.get(tab)!, seen = world.seen.get(tab)!
      expect(seen.nonDeltas, "non-deltas-in-order").toEqual(raw.nonDeltas)
      expect(seen.busy, "busy-matches").toEqual(raw.busy)
      expect(seen.items.map((i) => i.id), "same-items").toEqual(raw.items.map((i) => i.id))
      // A held delta may leave a text or a thought short, but never different.
      seen.items.forEach((item, at) => {
        const want = raw.items[at]!
        const streamed = (item.type === "text" || item.type === "thinking") && item.type === want.type
        if (!streamed) return expect(item, "same-items").toEqual(want)
        const [have, full] = [item.text ?? "", (want as typeof item).text ?? ""]
        assert(full.startsWith(have), "deltas-only-lag", `${item.id} shows "${have}" but the agent sent "${full}"`)
      })
    }
  },
})
