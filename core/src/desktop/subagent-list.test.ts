import { describe, expect, test } from "bun:test"
import type { Subagent, SubagentMeta, ThreadEvent, ThreadItem } from "@comet/protocol"
import { SubagentList } from "./subagent-list"

const text = (id: string, words = id): ThreadItem => ({ type: "text", id, text: words, done: true })
const meta = (id: string, more: Partial<SubagentMeta> = {}): SubagentMeta => ({ id, description: id, status: "completed", background: false, startedAt: 1, toolUses: 0, ...more })
const task = (id: string, more: Partial<SubagentMeta> = {}) => meta(id, { agent: "codex", ...more })
const listOf = (...metas: SubagentMeta[]) => { const list = new SubagentList(); for (const subagent of metas) list.take({ kind: "subagent.meta", subagent }); return list }
const shown = (list: SubagentList) => list.catchUpEvents().flatMap((e) => (e.kind === "subagent" ? [e.subagent] : []))
const earlier = (events: readonly ThreadEvent[]) => events.flatMap((e) => (e.kind === "subagents.earlier" ? [e.subagents.map(({ id }) => id)] : []))

describe("SubagentList.take", () => {
  test("builds a subagent from its events, and tells the clients each one", () => {
    const list = new SubagentList(), full: Subagent = { ...meta("s", { status: "running" }), items: [text("i1")] }
    const events = [
      { kind: "subagent", subagent: full },
      { kind: "subagent.meta", subagent: meta("s", { status: "running", description: "renamed" }) },
      { kind: "subagent.items", id: "s", items: [text("i1", "A"), text("i2")], toolUses: 3 },
      { kind: "subagent.items", id: "s", items: [text("i3")] },
      { kind: "subagent.items.remove", id: "s", ids: ["i1", "i3"] },
    ] as const
    for (const event of events) expect(list.take(event)).toEqual([event])
    expect(shown(list)).toEqual([{ ...full, description: "renamed", toolUses: 3, items: [text("i2")] }])
  })

  test("drops the items of a subagent that is not in the list", () => {
    const list = listOf(task("a"))
    list.newTurn()
    for (const id of ["a", "missing"]) for (const event of [{ kind: "subagent.items", id, items: [text("x")] }, { kind: "subagent.items.remove", id, ids: ["x"] }] as const) expect(list.take(event)).toEqual([])
    expect(shown(list)).toEqual([])
  })

  test("says whether a subagent runs", () => {
    expect([listOf(), listOf(meta("a")), listOf(meta("a"), meta("b", { status: "running" }))].map((list) => list.running)).toEqual([false, false, true])
  })
})

describe("a new turn", () => {
  test("moves the tasks of a tree that ended to the record, and drops an agent's own subagent", () => {
    const list = listOf(task("a", { startedAt: 1, prompt: "Look" }), task("b", { parentId: "a", status: "failed", startedAt: 2 }), meta("own"))
    list.take({ kind: "subagent.items", id: "a", items: [text("x")] })
    const record = { kind: "subagents.earlier", subagents: [task("b", { parentId: "a", status: "failed", startedAt: 2 }), task("a", { startedAt: 1 })] } as const
    expect(list.newTurn()).toEqual([{ kind: "subagents.drop", ids: ["a", "b", "own"] }, record])
    expect([list.size, list.catchUpEvents()]).toEqual([0, [record]])
    expect(list.newTurn()).toEqual([])
  })

  test("sends no record when only an agent's own subagents left", () => {
    expect(listOf(task("a", { status: "running" }), meta("own")).newTurn()).toEqual([{ kind: "subagents.drop", ids: ["own"] }])
  })

  test.each([["runs", { status: "running" }], ["waits for the user", { status: "stopped", asks: "" }]] as const)("keeps a whole tree while a task deep in it %s, and no other tree", (_, live) => {
    const list = listOf(task("a"), task("b", { parentId: "a" }), task("c", { parentId: "b", ...live }), task("sibling", { parentId: "a" }), task("other"))
    expect(list.newTurn()[0]).toEqual({ kind: "subagents.drop", ids: ["other"] })
    expect(shown(list).map(({ id }) => id)).toEqual(["a", "b", "c", "sibling"])
  })

  test("takes a subagent whose parent is not in the list as a root", () => {
    const list = listOf(task("b", { parentId: "gone" }), task("c", { parentId: "b" }))
    expect(list.newTurn()[0]).toEqual({ kind: "subagents.drop", ids: ["b", "c"] })
  })
})

test("a saved task that goes on brings its whole tree back with its items, and leaves the rest of the record", () => {
  const saved = [task("a"), task("b", { parentId: "a" }), task("c", { parentId: "b" }), task("other")]
  const full = (id: string) => ({ ...saved.find((s) => s.id === id)!, prompt: `Do ${id}`, items: [text(`${id}-1`)] })
  const list = new SubagentList(saved, (ids) => ids.map(full))
  expect([list.find("a"), list.find("none")]).toEqual([full("a"), undefined])
  const goes = { kind: "subagent.meta", subagent: task("b", { parentId: "a", status: "running" }) } as const
  expect(list.take(goes)).toEqual([
    ...saved.slice(0, 3).map((s) => ({ kind: "subagent" as const, subagent: full(s.id) })),
    { kind: "subagents.earlier", subagents: [task("other")] },
    goes,
  ])
  expect(shown(list)[1]).toEqual({ ...goes.subagent, items: [text("b-1")] })
  expect(list.find("b")).toEqual(shown(list)[1])
  expect(list.newTurn()).toEqual([])
  list.take({ kind: "subagent.meta", subagent: saved[1]! })
  expect(earlier(list.newTurn())).toEqual([["other", "a", "b", "c"]])
})

test("a session that closed leaves nothing in the list, whatever still reads as running", () => {
  const list = listOf(task("a"), meta("own", { status: "running" }))
  expect(list.clear()).toEqual([{ kind: "subagents.drop", ids: ["a", "own"] }, { kind: "subagents.earlier", subagents: [task("a")] }])
  expect(list.clear()).toEqual([])
})
