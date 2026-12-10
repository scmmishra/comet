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

test("supports agent/model metadata and incremental addItems/removeItems updates", () => {
  const events: ThreadEvent[] = []
  const tracker = new SubagentTracker((event) => events.push(event))

  tracker.open("delegated:1", {
    description: "Review login",
    agent: "codex",
    model: "GPT-6",
    background: false,
    prompt: "Check login",
    startedAt: 200,
  })
  expect(tracker.get("delegated:1")).toMatchObject({ id: "delegated:1", agent: "codex", model: "GPT-6", toolUses: 0 })

  const readTool = toolItem("t1")
  const msg1: ThreadItem = { type: "text", id: "txt1", text: "Scanning", done: false }
  expect(tracker.addItems("delegated:1", [readTool, msg1], true)).toBe(true)
  expect(tracker.get("delegated:1")?.toolUses).toBe(1)
  expect(events.at(-1)).toEqual({ kind: "subagent.items", id: "delegated:1", items: [readTool, msg1], toolUses: 1 })

  // Removing a missing item emits nothing; removing an existing item and adding another updates toolUses.
  expect(tracker.removeItems("delegated:1", ["missing"])).toBe(false)
  const writeTool: ThreadItem = { ...toolItem("t2"), name: "Edit" }
  expect(tracker.removeItems("delegated:1", ["txt1"])).toBe(true)
  expect(tracker.addItems("delegated:1", [writeTool], true)).toBe(true)
  expect(events.slice(-2)).toEqual([
    { kind: "subagent.items.remove", id: "delegated:1", ids: ["txt1"] },
    { kind: "subagent.items", id: "delegated:1", items: [writeTool], toolUses: 2 },
  ])
  expect(tracker.get("delegated:1")?.items).toEqual([readTool, writeTool])
})
