import { expect, test } from "bun:test"
import type { ThreadEvent, ThreadItem } from "@comet/protocol"
import { SubagentTracker } from "./subagents"

const toolItem = (id: string): Extract<ThreadItem, { type: "tool" }> => ({
  type: "tool",
  id,
  name: "Read",
  summary: "a.ts",
  kind: "read",
  label: "Read a.ts",
})

test("tracks subagent lifecycle, item counting, removals, reopen, and stopRunning", () => {
  const events: ThreadEvent[] = []
  const tracker = new SubagentTracker((event) => events.push(event))

  tracker.open("sa-1", { description: "Explore code", type: "Explore", background: false, prompt: "Inspect", startedAt: 100 })
  tracker.open("sa-1", { description: "Duplicate", background: true })
  expect(tracker.running).toBe(true)
  expect(tracker.get("sa-1")).toMatchObject({ id: "sa-1", description: "Explore code", status: "running", startedAt: 100, toolUses: 0, items: [] })

  tracker.addItems("sa-1", [toolItem("t1"), { type: "text", id: "txt1", text: "hi", done: true }], true)
  expect(tracker.get("sa-1")).toMatchObject({ toolUses: 1 })
  expect(tracker.get("sa-1")?.items).toHaveLength(2)
  expect(events.at(-1)).toMatchObject({ kind: "subagent.items", id: "sa-1", toolUses: 1 })

  tracker.removeItems("sa-1", ["txt1"])
  expect(tracker.get("sa-1")?.items.map((i) => i.id)).toEqual(["t1"])
  expect(events.at(-1)).toEqual({ kind: "subagent.items.remove", id: "sa-1", ids: ["txt1"] })

  tracker.end("sa-1", "completed", 500, { summary: "Done" })
  tracker.end("sa-1", "failed", 900)
  expect(tracker.get("sa-1")).toMatchObject({ status: "failed", endedAt: 500, summary: "Done" })
  expect(tracker.running).toBe(false)

  tracker.reopen("sa-1", { background: true })
  expect(tracker.get("sa-1")).toMatchObject({ status: "running", background: true })
  expect(tracker.get("sa-1")?.endedAt).toBeUndefined()
  expect(tracker.running).toBe(true)

  tracker.stopRunning(800)
  expect(tracker.running).toBe(false)
  expect(events.at(-1)).toMatchObject({ kind: "subagent.meta", subagent: { id: "sa-1", status: "stopped", endedAt: 800 } })
})

test("goes on with a restored subagent once it is reopened, with its facts, items and tool count", () => {
  const events: ThreadEvent[] = []
  const tracker = new SubagentTracker((event) => events.push(event))

  const known = { id: "thr_1", description: "Review login", agent: "codex", model: "GPT-6", background: false, prompt: "Check login" } as const
  tracker.restore({ ...known, status: "completed", startedAt: 100, endedAt: 150, summary: "Fine.", toolUses: 1, items: [toolItem("t0")] })
  expect([tracker.running, events]).toEqual([false, []])
  tracker.reopen("thr_1", { startedAt: 200 })
  expect(events).toEqual([{ kind: "subagent.meta", subagent: { ...known, status: "running", startedAt: 200, toolUses: 1 } }])

  const readTool = toolItem("t1")
  const msg1: ThreadItem = { type: "text", id: "txt1", text: "Scanning", done: false }
  expect(tracker.addItems("thr_1", [readTool, msg1], true)).toBe(true)
  expect(tracker.get("thr_1")?.toolUses).toBe(2)
  expect(events.at(-1)).toEqual({ kind: "subagent.items", id: "thr_1", items: [readTool, msg1], toolUses: 2 })

  expect(tracker.removeItems("thr_1", ["missing"])).toBe(false)
  const writeTool: ThreadItem = { ...toolItem("t2"), name: "Edit" }
  expect(tracker.removeItems("thr_1", ["txt1"])).toBe(true)
  expect(tracker.addItems("thr_1", [writeTool], true)).toBe(true)
  expect(events.slice(-2)).toEqual([
    { kind: "subagent.items.remove", id: "thr_1", ids: ["txt1"] },
    { kind: "subagent.items", id: "thr_1", items: [writeTool], toolUses: 3 },
  ])
  expect(tracker.get("thr_1")?.items).toEqual([toolItem("t0"), readTool, writeTool])
})

test("tells what a subagent asks only when it changes, and drops it once it is answered", () => {
  const events: ThreadEvent[] = [], tracker = new SubagentTracker((event) => events.push(event))
  tracker.open("a", { description: "Look", background: false })
  events.length = 0
  for (const words of ["Which one?", "Which one?", undefined, undefined]) tracker.ask("a", words)
  expect(events.map((event) => event.kind === "subagent.meta" && ("asks" in event.subagent ? event.subagent.asks : "nothing"))).toEqual(["Which one?", "nothing"])
})

test("a reopened subagent drops how it ended, and one that still runs keeps the summary of its progress", () => {
  const tracker = new SubagentTracker(() => {})
  tracker.open("a", { description: "Look", background: false })
  tracker.update("a", { summary: "Halfway." })
  tracker.reopen("a")
  expect(tracker.get("a")!.summary).toBe("Halfway.")
  tracker.end("a", "completed", 5, { summary: "Done." })
  expect(tracker.get("a")).toMatchObject({ endedAt: 5, summary: "Done." })
  tracker.reopen("a")
  for (const field of ["endedAt", "summary"]) expect(tracker.get("a")).not.toHaveProperty(field)
})
