import { expect, jest, test } from "bun:test"
import type { CoreMessage, StepKind, ThreadEvent, ThreadItem, ThreadRow } from "@comet/protocol"
import { DesktopClients } from "../../src/desktop/clients"
import { DeltaCoalescer } from "../../src/desktop/coalescer"
import { ThreadRows, threadRows } from "../../src/desktop/thread-rows"
import { createRng, type Rng } from "./prng"

const STEP_KINDS: readonly StepKind[] = ["command", "edit", "read", "search", "web", "other"]

function randomItem(rng: Rng, id: string): ThreadItem {
  const kind = rng.int(0, 12)
  switch (kind) {
    case 0:
      return { type: "user", id, text: rng.bool(0.2) ? "/compact" : `prompt ${id}`, at: rng.int(1000, 9999) }
    case 1:
      return { type: "handoff", id, from: { agent: "claude", model: "opus" }, to: { agent: "codex" } }
    case 2:
      return { type: "thinking", id, text: `thought ${id}`, kind: "thought", label: `Thinking ${id}` }
    case 3: {
      const stepKind = rng.pick(STEP_KINDS)
      const done = rng.bool(0.7)
      return {
        type: "tool",
        id,
        name: "Tool",
        summary: `summary ${id}`,
        kind: stepKind,
        label: `Label ${id}`,
        ...(stepKind === "read" || stepKind === "edit" ? { file: `src/${id}.ts` } : {}),
        ...(done ? { result: { output: "ok", isError: rng.bool(0.2) } } : {}),
      }
    }
    case 4:
      return {
        type: "text",
        id,
        text: rng.bool(0.25) ? "Done." : "A ".repeat(rng.int(40, 140)) + id,
        done: rng.bool(0.8),
        at: rng.int(1000, 9999),
      }
    case 5:
      return {
        type: "permission",
        id,
        requestId: `req-${id}`,
        tool: "Bash",
        kind: "command",
        detail: "echo hi",
        allowSession: true,
        ...(rng.bool(0.5) ? { answered: true } : {}),
      }
    case 6:
      return {
        type: "question",
        id,
        requestId: `q-${id}`,
        questions: [{ header: "Q", question: "Pick?", options: [{ label: "Yes" }], multiSelect: false }],
      }
    case 7:
      return { type: "visual", id, title: "Chart", parts: [{ type: "markdown", text: "| a | b |" }] }
    case 8:
      return { type: "error", id, message: `error ${id}` }
    case 9:
      return { type: "notice", id, text: `notice ${id}`, warning: rng.bool(0.5) }
    case 10:
      return { type: "compaction", id, status: rng.pick(["running", "done", "failed", "stopped"]) }
    case 11:
      return { type: "result", id, durationMs: rng.int(10, 500), isError: rng.bool(0.2), stopped: rng.bool(0.2) }
    default:
      return { type: "changes", id, files: [{ path: `src/${id}.ts`, status: "modified", additions: 1, deletions: 0 }] }
  }
}

function applyRowMessage(current: ThreadRow[], msg: CoreMessage | undefined): ThreadRow[] {
  if (!msg) return current
  if (msg.type === "session.history") return msg.rows ? [...msg.rows] : current
  if (msg.type === "session.rows") return [...msg.rows]
  if (msg.type === "session.rows.patch") return [...current.slice(0, msg.from), ...msg.rows]
  return current
}

test("ThreadRows incremental session.rows.patch always equals full threadRows(items, busy) across 150 seeds", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const rng = createRng(seed)
    const tracker = new ThreadRows()
    let idSeq = 1
    let modelItems: ThreadItem[] = Array.from({ length: rng.int(0, 6) }, () => randomItem(rng, `i${idSeq++}`))
    let modelBusy = false
    let clientRows: ThreadRow[] = []

    const seedMsg: CoreMessage = { type: "session.history", tabId: "tab-1", items: modelItems }
    const prepared = tracker.prepare(seedMsg)
    clientRows = applyRowMessage(clientRows, prepared)
    const afterSeed = tracker.after(prepared)
    clientRows = applyRowMessage(clientRows, afterSeed)
    expect(clientRows).toEqual(threadRows(modelItems, modelBusy))

    for (let step = 0; step < 40; step++) {
      const op = rng.int(0, 9)
      if (op === 0 && step % 10 === 0) {
        modelItems = Array.from({ length: rng.int(0, 5) }, () => randomItem(rng, `i${idSeq++}`))
        modelBusy = false
        const hist: CoreMessage = { type: "session.history", tabId: "tab-1", items: modelItems }
        if (rng.bool(0.5)) {
          const p = tracker.prepare(hist)
          clientRows = applyRowMessage(clientRows, p)
          clientRows = applyRowMessage(clientRows, tracker.after(p))
        } else {
          clientRows = applyRowMessage(clientRows, tracker.after(hist))
        }
      } else if (op <= 4 || modelItems.length === 0) {
        const nextItem = randomItem(rng, `i${idSeq++}`)
        modelItems = [...modelItems, nextItem]
        const msg = tracker.after({ type: "session.event", tabId: "tab-1", event: { kind: "item", item: nextItem } })
        clientRows = applyRowMessage(clientRows, msg)
      } else if (op <= 6) {
        const idx = rng.int(0, modelItems.length - 1)
        const target = modelItems[idx]!
        const updated = target.type === "permission" ? { ...target, answered: !target.answered } : randomItem(rng, target.id)
        modelItems = modelItems.map((entry, i) => (i === idx ? updated : entry))
        const msg = tracker.after({ type: "session.event", tabId: "tab-1", event: { kind: "item", item: updated } })
        clientRows = applyRowMessage(clientRows, msg)
      } else if (op <= 8) {
        const count = rng.int(1, Math.min(3, modelItems.length))
        const victimIds: string[] = []
        for (let k = 0; k < count; k++) victimIds.push(rng.pick(modelItems).id)
        const victims = new Set(victimIds)
        modelItems = modelItems.filter((entry) => !victims.has(entry.id))
        const msg = tracker.after({ type: "session.event", tabId: "tab-1", event: { kind: "items.remove", ids: victimIds } })
        clientRows = applyRowMessage(clientRows, msg)
      } else {
        modelBusy = !modelBusy
        const msg = tracker.after({ type: "session.event", tabId: "tab-1", event: { kind: "status", busy: modelBusy } })
        clientRows = applyRowMessage(clientRows, msg)
      }

      const oracle = threadRows(modelItems, modelBusy)
      if (Bun.deepEquals(clientRows, oracle) === false) {
        throw new Error(`ThreadRows oracle mismatch at seed=${seed}, step=${step}`)
      }
    }
  }
})

interface ReducedTab {
  items: ThreadItem[]
  busy: boolean
  nonDeltas: ThreadEvent[]
}

function reduceEvent(tab: ReducedTab, event: ThreadEvent) {
  if (event.kind === "text.delta") {
    const idx = tab.items.findIndex((i) => i.id === event.id)
    const cur = idx >= 0 ? tab.items[idx] : undefined
    if (cur?.type === "text") tab.items[idx] = { ...cur, text: cur.text + event.delta }
    return
  }
  if (event.kind === "thought.delta") {
    const idx = tab.items.findIndex((i) => i.id === event.id)
    const cur = idx >= 0 ? tab.items[idx] : undefined
    if (cur?.type === "thinking") {
      tab.items[idx] = {
        ...cur,
        text: (cur.text ?? "") + event.delta,
        ...(event.label !== undefined ? { label: event.label } : {}),
      }
    }
    return
  }
  tab.nonDeltas.push(event)
  if (event.kind === "item") {
    const idx = tab.items.findIndex((i) => i.id === event.item.id)
    if (idx >= 0) tab.items[idx] = event.item
    else tab.items.push(event.item)
  } else if (event.kind === "items.remove") {
    const victims = new Set(event.ids)
    tab.items = tab.items.filter((i) => !victims.has(i.id))
  } else if (event.kind === "status") {
    tab.busy = event.busy
  }
}

test("DeltaCoalescer preserves final items, non-delta ordering, and tab isolation across 150 seeds", async () => {
  const tabs = ["tab-a", "tab-b", "tab-c"] as const
  for (let seed = 1; seed <= 150; seed++) {
    const rng = createRng(seed)
    const rawState = new Map<string, ReducedTab>()
    const coalescedState = new Map<string, ReducedTab>()
    for (const tabId of tabs) {
      rawState.set(tabId, { items: [], busy: false, nonDeltas: [] })
      coalescedState.set(tabId, { items: [], busy: false, nonDeltas: [] })
    }
    const coalescer = new DeltaCoalescer((tabId, event) => {
      reduceEvent(coalescedState.get(tabId)!, event)
    }, 2)

    const activeText = new Map<string, string>()
    const activeThought = new Map<string, string>()
    let idSeq = 1

    for (let step = 0; step < 60; step++) {
      const tabId = rng.pick(tabs)
      const op = rng.int(0, 7)
      let event: ThreadEvent
      if (op <= 2) {
        let tid = activeText.get(tabId)
        if (!tid || rng.bool(0.15)) {
          tid = `txt-${idSeq++}`
          activeText.set(tabId, tid)
          const startEvent: ThreadEvent = { kind: "item", item: { type: "text", id: tid, text: "", done: false } }
          reduceEvent(rawState.get(tabId)!, startEvent)
          coalescer.push(tabId, startEvent)
        }
        event = { kind: "text.delta", id: tid, delta: `w${step} ` }
      } else if (op <= 4) {
        let thId = activeThought.get(tabId)
        if (!thId || rng.bool(0.15)) {
          thId = `th-${idSeq++}`
          activeThought.set(tabId, thId)
          const startEvent: ThreadEvent = { kind: "item", item: { type: "thinking", id: thId, text: "", kind: "thought", label: "Thinking" } }
          reduceEvent(rawState.get(tabId)!, startEvent)
          coalescer.push(tabId, startEvent)
        }
        event = {
          kind: "thought.delta",
          id: thId,
          delta: `t${step} `,
          ...(rng.bool(0.4) ? { label: `Phase ${step}` } : {}),
        }
      } else if (op === 5) {
        const curTextId = activeText.get(tabId)
        if (curTextId) {
          activeText.delete(tabId)
          const existing = rawState.get(tabId)!.items.find((i) => i.id === curTextId)
          event = { kind: "item", item: { type: "text", id: curTextId, text: existing?.type === "text" ? existing.text : "", done: true, at: step } }
        } else {
          event = { kind: "item", item: { type: "tool", id: `tool-${idSeq++}`, name: "Read", summary: "a.ts", kind: "read", label: "Read a.ts" } }
        }
      } else if (op === 6) {
        const items = rawState.get(tabId)!.items
        const victim = items.length ? rng.pick(items).id : `missing-${step}`
        event = { kind: "items.remove", ids: [victim] }
      } else {
        event = { kind: "status", busy: rng.bool(0.5) }
      }

      reduceEvent(rawState.get(tabId)!, event)
      coalescer.push(tabId, event)
      if (rng.bool(0.08)) coalescer.flush(tabId)
    }

    for (const tabId of tabs) coalescer.flush(tabId)
    coalescer.close()

    for (const tabId of tabs) {
      const expected = rawState.get(tabId)!
      const actual = coalescedState.get(tabId)!
      if (!Bun.deepEquals(actual.items, expected.items)) {
        throw new Error(`DeltaCoalescer item mismatch for ${tabId} at seed=${seed}`)
      }
      if (!Bun.deepEquals(actual.nonDeltas, expected.nonDeltas)) {
        throw new Error(`DeltaCoalescer non-delta ordering mismatch for ${tabId} at seed=${seed}`)
      }
      expect(actual.busy).toBe(expected.busy)
    }
  }
})

test("a paired device that connects and loads at any moment ends up with the items and rows of the Mac, across 150 seeds", () => {
  jest.useFakeTimers()
  try {
    for (let seed = 1; seed <= 150; seed++) {
      const rng = createRng(seed), clients = new DesktopClients(), core: ReducedTab = { items: [], busy: false, nonDeltas: [] }
      const client = () => {
        const tab: ReducedTab = { items: [], busy: false, nonDeltas: [] }
        let rows: ThreadRow[] = []
        return {
          tab, rows: () => rows, close() {},
          send(data: string | Uint8Array) {
            const message = JSON.parse(data as string) as CoreMessage
            rows = applyRowMessage(rows, message)
            if (message.type === "session.history") { tab.items = [...message.items]; tab.nonDeltas = [] }
            if (message.type === "session.event") reduceEvent(tab, message.event)
            return 1
          },
        }
      }
      const mac = client(), devices: ReturnType<typeof client>[] = []
      const load = (device: ReturnType<typeof client>) => {
        // As the core answers `thread.load`: it seeds the rows of the whole thread, then sends the items and the state.
        const rows = clients.seedRows(device, "t", core.items)!, reply = clients.replyTo(device)
        reply({ type: "session.history", tabId: "t", items: core.items, rows })
        reply({ type: "session.event", tabId: "t", event: { kind: "status", busy: core.busy } })
      }
      clients.add(mac)
      const push = (event: ThreadEvent) => { reduceEvent(core, event); clients.broadcast({ type: "session.event", tabId: "t", event }) }
      let idSeq = 1
      push({ kind: "status", busy: true })
      for (let step = 0; step < 80; step++) {
        const open = core.items.findLast((i) => (i.type === "text" && !i.done) || i.type === "thinking"), op = rng.int(0, 11)
        if (op <= 6 && open) push({ kind: open.type === "text" ? "text.delta" : "thought.delta", id: open.id, delta: `d${step} ` })
        else if (op === 7) push({ kind: "item", item: { type: "thinking", id: `h${idSeq++}`, text: "", kind: "thought", label: "Thinking" } })
        else if (op === 8 && open?.type === "text") push({ kind: "item", item: { ...open, done: true } })
        else if (op === 9) { const device = client(); clients.add(device, { remote: true }); devices.push(device); load(device) }
        else if (op === 10 && devices.length) load(rng.pick(devices))
        else push({ kind: "item", item: { type: "text", id: `x${idSeq++}`, text: "", done: false } })
        jest.advanceTimersByTime(rng.pick([0, 5, 30, 120]))
      }
      jest.advanceTimersByTime(100)
      for (const device of devices) {
        expect(device.tab.items).toEqual(core.items)
        expect(device.rows()).toEqual(threadRows(core.items, core.busy))
      }
      expect(mac.tab.items).toEqual(core.items)
      clients.closeAll(1000, "done")
    }
  } finally { jest.useRealTimers() }
})
