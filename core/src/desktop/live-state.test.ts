import { describe, expect, test } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import type { Subagent, ThreadItem } from "@comet/protocol"
import { LiveState } from "./live-state"

const text = (id: string, t: string, done = false): ThreadItem => ({ type: "text", id, text: t, done })
const user = (id: string, t: string): ThreadItem => ({ type: "user", id, text: t })
const thinking = (id: string, t?: string, label = "Thinking"): ThreadItem => ({ type: "thinking", id, label, ...(t !== undefined ? { text: t } : {}) }) as ThreadItem
const subagent = (id: string, status: Subagent["status"] = "running", items: ThreadItem[] = []): Subagent => ({ id, description: id, status, background: false, startedAt: 1, toolUses: 0, items })
const busy = (state: LiveState) => state.take({ kind: "status", busy: true })

const items = (state: LiveState) => state.mergeItems([])
const subagents = (state: LiveState) => state.catchUpEvents([]).flatMap((e) => (e.kind === "subagent" ? [e.subagent] : []))

describe("LiveState.take", () => {
  test("an item is added, then replaced in place by id", () => {
    const s = new LiveState()
    s.take({ kind: "item", item: text("a", "one") })
    s.take({ kind: "item", item: text("b", "two") })
    s.take({ kind: "item", item: text("a", "uno", true) })
    expect(items(s)).toEqual([text("a", "uno", true), text("b", "two")])
  })

  test("text.delta appends only to the text item with that id", () => {
    const s = new LiveState()
    s.take({ kind: "item", item: text("a", "Hel") })
    s.take({ kind: "item", item: thinking("b", "x") })
    s.take({ kind: "text.delta", id: "a", delta: "lo" })
    s.take({ kind: "text.delta", id: "b", delta: "!" })
    s.take({ kind: "text.delta", id: "missing", delta: "?" })
    expect(items(s)).toEqual([text("a", "Hello"), thinking("b", "x")])
  })

  test("thought.delta appends to thinking, starts from no text, and takes a label only when given", () => {
    const s = new LiveState()
    s.take({ kind: "item", item: thinking("t") })
    s.take({ kind: "item", item: text("a", "x") })
    s.take({ kind: "thought.delta", id: "t", delta: "ab" })
    expect(items(s)[0]).toEqual(thinking("t", "ab"))
    s.take({ kind: "thought.delta", id: "t", delta: "c", label: "Planning" })
    s.take({ kind: "thought.delta", id: "a", delta: "!" })
    expect(items(s)).toEqual([thinking("t", "abc", "Planning"), text("a", "x")])
  })

  test("items.remove drops the items, and a later item with that id comes back", () => {
    const s = new LiveState()
    s.take({ kind: "item", item: text("a", "1") })
    s.take({ kind: "item", item: text("b", "2") })
    s.take({ kind: "items.remove", ids: ["a"] })
    expect(s.mergeItems([text("a", "old")])).toEqual([text("b", "2")])
    s.take({ kind: "item", item: text("a", "new") })
    expect(s.mergeItems([text("a", "old")])).toEqual([text("a", "new"), text("b", "2")])
  })

  test("subagent events build the subagent", () => {
    const s = new LiveState()
    s.take({ kind: "subagent.items", id: "s", items: [text("x", "ignored")] })
    expect(subagents(s)).toEqual([])
    s.take({ kind: "subagent", subagent: subagent("s", "running", [text("i1", "a")]) })
    const { items: _, ...meta } = subagent("s", "running")
    s.take({ kind: "subagent.meta", subagent: { ...meta, description: "renamed" } })
    expect(subagents(s)).toEqual([{ ...subagent("s", "running", [text("i1", "a")]), description: "renamed" }])
    s.take({ kind: "subagent.items", id: "s", items: [text("i1", "A"), text("i2", "b")], toolUses: 3 })
    expect(subagents(s)[0]).toMatchObject({ items: [text("i1", "A"), text("i2", "b")], toolUses: 3 })
    s.take({ kind: "subagent.items", id: "s", items: [text("i3", "c")] })
    expect(subagents(s)[0]!.toolUses).toBe(3)
    s.take({ kind: "subagent.items.remove", id: "s", ids: ["i1", "i3"] })
    expect(subagents(s)[0]!.items).toEqual([text("i2", "b")])
  })

  test("a meta for a new subagent starts with no items", () => {
    const s = new LiveState()
    const { items: _, ...meta } = subagent("n")
    s.take({ kind: "subagent.meta", subagent: meta })
    expect(subagents(s)).toEqual([subagent("n")])
  })

  test("background, stopping and retry are kept for catch-up", () => {
    const s = new LiveState()
    s.take({ kind: "background", tasks: [{ id: "b1", label: "npm test", startedAt: 5 }] })
    s.take({ kind: "stopping", since: 9, unresponsive: true })
    s.take({ kind: "retry", attempt: 2, delayMs: 100, error: "overloaded" })
    expect(s.catchUpEvents([])).toEqual([
      { kind: "background", tasks: [{ id: "b1", label: "npm test", startedAt: 5 }] },
      { kind: "stopping", since: 9, unresponsive: true },
      { kind: "retry", attempt: 2, delayMs: 100, error: "overloaded" },
    ])
    s.take({ kind: "retry", attempt: 3, maxRetries: 5, delayMs: 200, error: "again" })
    expect(s.catchUpEvents([]).at(-1)).toEqual({ kind: "retry", attempt: 3, maxRetries: 5, delayMs: 200, error: "again" })
  })

  test("the end of a turn clears its items, removals, stopping and retry, and keeps subagents and background tasks", () => {
    const s = new LiveState()
    busy(s)
    expect(s.busy).toBe(true)
    s.take({ kind: "item", item: text("a", "1") })
    s.take({ kind: "items.remove", ids: ["gone"] })
    s.take({ kind: "background", tasks: [{ id: "b1", label: "x", startedAt: 1 }] })
    s.take({ kind: "stopping", since: 1, unresponsive: false })
    s.take({ kind: "retry", attempt: 1, delayMs: 1, error: "e" })
    s.take({ kind: "subagent", subagent: subagent("done", "completed") })
    s.take({ kind: "status", busy: false })
    expect(s.busy).toBe(false)
    expect(s.mergeItems([text("gone", "kept")])).toEqual([text("gone", "kept")])
    expect(s.catchUpEvents([])).toEqual([
      { kind: "subagent", subagent: subagent("done", "completed") },
      { kind: "background", tasks: [{ id: "b1", label: "x", startedAt: 1 }] },
    ])
    expect(s.active).toBe(true)
    s.take({ kind: "background", tasks: [] })
    expect(s.catchUpEvents([])).toEqual([{ kind: "subagent", subagent: subagent("done", "completed") }])
  })

  test("hasRunningSubagents reports only subagents currently running", () => {
    const s = new LiveState()
    expect(s.hasRunningSubagents()).toBe(false)
    s.take({ kind: "subagent", subagent: subagent("s1", "running") })
    expect(s.hasRunningSubagents()).toBe(true)
    const { items: _, ...meta } = subagent("s1", "completed")
    s.take({ kind: "subagent.meta", subagent: meta })
    expect(s.hasRunningSubagents()).toBe(false)
  })

  test("the start of a turn drops finished subagents and keeps running ones", () => {
    const s = new LiveState()
    for (const status of ["running", "completed", "failed", "stopped"] as const) s.take({ kind: "subagent", subagent: subagent(status, status) })
    s.take({ kind: "stopping", since: 1, unresponsive: false })
    busy(s)
    expect(s.catchUpEvents([])).toEqual([{ kind: "status", busy: true }, { kind: "subagent", subagent: subagent("running") }])
  })

  test("a busy status mid-turn keeps the turn's finished subagents", () => {
    const s = new LiveState()
    busy(s)
    s.take({ kind: "subagent", subagent: subagent("done", "completed") })
    busy(s)
    expect(subagents(s)).toEqual([subagent("done", "completed")])
    s.take({ kind: "status", busy: false })
    busy(s)
    expect(subagents(s)).toEqual([])
  })

  test("an item, text.delta or thought.delta clears the retry", () => {
    const retry = { kind: "retry", attempt: 1, delayMs: 1, error: "e" } as const
    const retried = (s: LiveState) => s.catchUpEvents([]).some((e) => e.kind === "retry")
    const s = new LiveState()
    s.take({ kind: "item", item: text("a", "") })
    s.take({ kind: "item", item: thinking("t") })
    for (const next of [
      { kind: "item", item: text("b", "x") },
      { kind: "text.delta", id: "a", delta: "x" },
      { kind: "thought.delta", id: "t", delta: "x" },
    ] as const) {
      s.take(retry)
      expect(retried(s)).toBe(true)
      s.take(next)
      expect(retried(s)).toBe(false)
    }
  })
})

describe("LiveState.active", () => {
  test("is false when nothing is live, and true for each kind of live state", () => {
    expect(new LiveState().active).toBe(false)
    const cases: ((s: LiveState) => void)[] = [
      busy,
      (s) => s.take({ kind: "item", item: text("a", "") }),
      (s) => s.take({ kind: "subagent", subagent: subagent("s") }),
      (s) => s.take({ kind: "background", tasks: [{ id: "b", label: "b", startedAt: 1 }] }),
      (s) => s.take({ kind: "stopping", since: 1, unresponsive: false }),
    ]
    for (const make of cases) {
      const s = new LiveState()
      make(s)
      expect(s.active).toBe(true)
    }
    const s = new LiveState()
    s.take({ kind: "retry", attempt: 1, delayMs: 1, error: "e" })
    s.take({ kind: "items.remove", ids: ["x"] })
    expect(s.active).toBe(false)
  })
})

describe("LiveState.mergeItems", () => {
  test("with nothing live returns a copy of the persisted items", () => {
    const persisted = [user("u", "hi"), text("a", "x")]
    const merged = new LiveState().mergeItems(persisted)
    expect(merged).toEqual(persisted)
    expect(merged).not.toBe(persisted)
  })

  test("replaces persisted items in place, drops removed ids, and puts new live items after the live item before them", () => {
    const s = new LiveState()
    s.take({ kind: "item", item: text("a", "live a") })
    s.take({ kind: "item", item: text("n", "new") })
    s.take({ kind: "items.remove", ids: ["b"] })
    const persisted = [user("u", "hi"), text("a", "old a"), text("b", "old b"), text("c", "c")]
    expect(s.mergeItems(persisted)).toEqual([user("u", "hi"), text("a", "live a"), text("n", "new"), text("c", "c")])
    expect(persisted.map((i) => i.id)).toEqual(["u", "a", "b", "c"])
  })

  test("an answered permission the store holds stays before the text that followed it", () => {
    const s = new LiveState()
    const perm: ThreadItem = { type: "permission", id: "p", requestId: "r", tool: "Bash", kind: "command", detail: "ls", allowSession: false, answered: true }
    s.take({ kind: "item", item: perm })
    s.take({ kind: "item", item: text("b", "after") })
    expect(s.mergeItems([user("u", "hi"), perm, text("z", "stored later")])).toEqual([user("u", "hi"), perm, text("b", "after"), text("z", "stored later")])
  })

  test("a live item with no live item before it in the store goes to the end", () => {
    const s = new LiveState()
    s.take({ kind: "item", item: text("n", "new") })
    expect(s.mergeItems([user("u", "hi"), text("z", "z")])).toEqual([user("u", "hi"), text("z", "z"), text("n", "new")])
  })

  test("only removals still filter the persisted items", () => {
    const s = new LiveState()
    s.take({ kind: "items.remove", ids: ["b"] })
    expect(s.mergeItems([text("a", "a"), text("b", "b")])).toEqual([text("a", "a")])
  })
})

describe("LiveState.catchUpEvents", () => {
  test("orders status, subagents, background, stopping, retry, then handoff items not already live", () => {
    const s = new LiveState()
    busy(s)
    s.take({ kind: "subagent", subagent: subagent("s1") })
    s.take({ kind: "subagent", subagent: subagent("s2") })
    s.take({ kind: "background", tasks: [{ id: "b", label: "b", startedAt: 1 }] })
    s.take({ kind: "stopping", since: 2, unresponsive: false })
    s.take({ kind: "item", item: text("dup", "live") })
    s.take({ kind: "retry", attempt: 1, delayMs: 3, error: "e" })
    expect(s.catchUpEvents([text("dup", "pending"), text("h", "handoff")])).toEqual([
      { kind: "status", busy: true },
      { kind: "subagent", subagent: subagent("s1") },
      { kind: "subagent", subagent: subagent("s2") },
      { kind: "background", tasks: [{ id: "b", label: "b", startedAt: 1 }] },
      { kind: "stopping", since: 2, unresponsive: false },
      { kind: "retry", attempt: 1, delayMs: 3, error: "e" },
      { kind: "item", item: text("h", "handoff") },
    ])
  })

  test("sends nothing for an idle state", () => {
    expect(new LiveState().catchUpEvents([])).toEqual([])
  })

  test("includeRequests emits only unanswered permission and question items for unhydrated background tabs", () => {
    const s = new LiveState()
    const openPerm: ThreadItem = { type: "permission", id: "p1", requestId: "r1", tool: "Bash", kind: "command", detail: "ls", allowSession: false }
    const answeredPerm: ThreadItem = { type: "permission", id: "p2", requestId: "r2", tool: "Bash", kind: "command", detail: "pwd", allowSession: false, answered: true }
    const openQuestion: ThreadItem = { type: "question", id: "q1", requestId: "rq1", questions: [{ header: "Pick", question: "Which?", multiSelect: false, options: [{ label: "A", description: "Option A" }] }] }
    const answeredQuestion: ThreadItem = { type: "question", id: "q2", requestId: "rq2", questions: [{ header: "Pick", question: "Which?", multiSelect: false, options: [{ label: "A", description: "Option A" }] }], answered: true }
    busy(s)
    s.take({ kind: "item", item: text("t1", "working") })
    s.take({ kind: "item", item: openPerm })
    s.take({ kind: "item", item: answeredPerm })
    s.take({ kind: "item", item: openQuestion })
    s.take({ kind: "item", item: answeredQuestion })

    expect(s.catchUpEvents([], false)).toEqual([{ kind: "status", busy: true }])
    expect(s.catchUpEvents([], true)).toEqual([
      { kind: "status", busy: true },
      { kind: "item", item: openPerm },
      { kind: "item", item: openQuestion },
    ])
  })
})

// A small pool of ids, so live items and removals often land on items the store holds.
const ids = gen.constantFrom("a", "b", "c", "d", "e", "f")
const version = (id: string, v: string): ThreadItem => ({ type: "text", id, text: v, done: true })
const stored = gen.uniqueArray(ids, { maxLength: 6 }).map((list) => list.map((id) => version(id, "stored")))
const liveEvents = gen.array(gen.oneOf(
  gen.tuple(ids, gen.int({ min: 1, max: 3 })).map(([id, n]) => ({ kind: "item" as const, item: version(id, `live ${n}`) })),
  gen.array(ids, { minLength: 1, maxLength: 2 }).map((removed) => ({ kind: "items.remove" as const, ids: removed })),
), { maxLength: 10 })

propTest("merging a turn's live items keeps each item once, at its latest value, and drops what the turn removed", property(stored, liveEvents, (persisted, events) => {
  const live = new LiveState()
  live.take({ kind: "status", busy: true })
  const latest = new Map<string, ThreadItem | null>()
  for (const event of events) {
    live.take(event)
    if (event.kind === "item") latest.set(event.item.id, event.item)
    else for (const id of event.ids) latest.set(id, null)
  }
  const merged = live.mergeItems(persisted)
  const mergedIds = merged.map((i) => i.id)
  expect(new Set(mergedIds).size).toBe(mergedIds.length)
  for (const [id, item] of latest) expect(merged.find((i) => i.id === id) ?? null).toEqual(item)
  const kept = persisted.filter((i) => latest.get(i.id) !== null).map((i) => i.id)
  expect(mergedIds.filter((id) => kept.includes(id))).toEqual(kept)
  for (const item of persisted) if (!latest.has(item.id)) expect(merged).toContainEqual(item)
}))
