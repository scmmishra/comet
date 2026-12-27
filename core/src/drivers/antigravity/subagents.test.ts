import { afterEach, expect, test } from "bun:test"
import type { Subagent, ThreadEvent, ThreadItem } from "@comet/protocol"
import { until } from "../../test-support"
import { AntigravitySubagents, type ChildSnapshot, type ChildTranscriptState } from "./children"

let active: AntigravitySubagents[] = []
afterEach(() => {
  for (const s of active.splice(0)) s.stopRunning()
})

function harness(opts: {
  children?: ChildSnapshot[] | undefined
  transcript?: (id: string, state: ChildTranscriptState) => { readonly items: ThreadItem[]; readonly model?: string }
  pollMs?: number
} = {}) {
  const events: ThreadEvent[] = []
  let children = opts.children
  const subagents = new AntigravitySubagents(
    (event) => events.push(event),
    () => children,
    opts.transcript ?? (() => ({ items: [] })),
    opts.pollMs ?? 10,
  )
  active.push(subagents)
  const itemsBySubagent = new Map<string, ThreadItem[]>()
  const metaBySubagent = new Map<string, Subagent>()
  const snapshots = () => {
    itemsBySubagent.clear()
    metaBySubagent.clear()
    for (const event of events) {
      if (event.kind === "subagent.meta") {
        metaBySubagent.set(event.subagent.id, { ...event.subagent, items: itemsBySubagent.get(event.subagent.id) ?? [] })
      } else if (event.kind === "subagent.items") {
        const list = [...(itemsBySubagent.get(event.id) ?? [])]
        for (const item of event.items) {
          const idx = list.findIndex((x) => x.id === item.id)
          if (idx >= 0) list[idx] = item
          else list.push(item)
        }
        itemsBySubagent.set(event.id, list)
        const prev = metaBySubagent.get(event.id)
        if (prev) metaBySubagent.set(event.id, { ...prev, items: list, ...(event.toolUses !== undefined ? { toolUses: event.toolUses } : {}) })
      }
    }
    return [...metaBySubagent.values()]
  }
  return {
    subagents,
    events,
    setChildren: (next: ChildSnapshot[] | undefined) => (children = next),
    snapshots,
    byId: (id: string) => snapshots().find((s) => s.id === id),
  }
}

test("opens subagent on invoke_subagent, streams incremental items and toolUses, and ends with summary", async () => {
  const childId = "0b1f8d3e-1111-4a5b-8c7d-000000000001"
  let step = 0
  const h = harness({
    children: [{ id: childId, description: "Auditor", type: "research", status: "running" }],
    transcript: (_id, state) => {
      if (step === 1 && state.offset === 0) {
        state.offset = 10
        return {
          model: "gemini-4-neon",
          items: [
            { type: "tool", id: "t1", name: "Read", kind: "read", summary: "a.ts", label: "Read a.ts" },
            { type: "text", id: "x1", text: "Done checking.", done: true },
          ],
        }
      }
      return { items: [] }
    },
  })

  h.subagents.onToolCall(
    {
      toolCallId: "call-1",
      title: "Run invoke_subagent",
      kind: "other",
      rawInput: { Role: "Auditor", TypeName: "research", Prompt: "Audit auth" },
    },
    "root-1",
    100,
  )
  step = 1
  h.subagents.sync("root-1", 200)
  expect(h.byId(childId)).toMatchObject({
    id: childId,
    description: "Auditor",
    type: "research",
    prompt: "Audit auth",
    model: "gemini-4-neon",
    status: "running",
    background: true,
    toolUses: 1,
    items: [
      { id: "t1", name: "Read" },
      { id: "x1", text: "Done checking." },
    ],
  })

  h.setChildren([{ id: childId, description: "Auditor", type: "research", status: "completed", endedAt: 350, summary: "Clean" }])
  h.subagents.sync("root-1", 400)
  expect(h.byId(childId)).toMatchObject({ status: "completed", endedAt: 350, summary: "Clean", toolUses: 1 })
  expect(h.subagents.running).toBe(false)
})

test("polls active subagents automatically until none remain running and stopRunning settles active ones", async () => {
  const childId = "0b1f8d3e-2222-4a5b-8c7d-000000000002"
  const h = harness({
    children: [{ id: childId, description: "Worker", status: "running" }],
    pollMs: 5,
  })
  h.subagents.onToolCall({ toolCallId: "c1", title: "Run invoke_subagent", kind: "other", rawOutput: { conversationId: childId } }, "root-1", 10)
  expect(h.byId(childId)).toMatchObject({ id: childId, status: "running" })
  h.setChildren([{ id: childId, description: "Worker", status: "completed", endedAt: 25 }])
  await Bun.sleep(25)
  expect(h.byId(childId)).toMatchObject({ status: "completed", endedAt: 25 })

  const child2 = "0b1f8d3e-3333-4a5b-8c7d-000000000003"
  h.setChildren([{ id: child2, description: "Late worker", status: "running" }])
  h.subagents.sync("root-1", 50)
  expect(h.subagents.running).toBe(true)
  h.subagents.stopRunning(90)
  expect(h.subagents.running).toBe(false)
  expect(h.byId(child2)).toMatchObject({ status: "stopped", endedAt: 90 })
})

test("ends the steps a subagent left open as it ends", () => {
  const steps = (status: "completed" | "stopped" | "session closed" | "completed, then session closed" | "completed, then stopped") => {
    const childId = "0b1f8d3e-6666-4a5b-8c7d-000000000001"
    const h = harness({
      children: [{ id: childId, description: "Worker", status: "running" }],
      transcript: (_id, state) => {
        if (!state.seq) {
          state.waiting.push({ id: `c${++state.seq}`, name: "run_command", args: { CommandLine: "eslint" } })
          state.running.push({ id: `c${++state.seq}`, name: "run_command", args: { CommandLine: "vite" }, task: "t1", startedAt: 150 })
        }
        return { items: [] }
      },
    })
    h.subagents.sync("root-1", 100)
    if (status === "session closed") h.subagents.stopRunning(200)
    else {
      h.setChildren([{ id: childId, description: "Worker", status: status === "stopped" ? status : "completed" }])
      h.subagents.sync("root-1", 200)
      if (status.endsWith("closed")) h.subagents.stopRunning(300)
      if (status.endsWith("then stopped")) {
        h.setChildren([{ id: childId, description: "Worker", status: "stopped" }])
        h.subagents.sync("root-1", 300)
      }
    }
    return h.byId(childId)?.items.flatMap((item) => (item.type === "tool" ? [item.label] : []))
  }
  expect(steps("completed")).toEqual(["Ran eslint"])
  expect(steps("completed, then session closed")).toEqual(["Ran eslint", "Stopped vite"])
  expect(steps("completed, then stopped")).toEqual(["Ran eslint", "Stopped vite"])
  expect(steps("stopped")).toEqual(["Stopped eslint", "Stopped vite"])
  expect(steps("session closed")).toEqual(["Stopped eslint", "Stopped vite"])
})

test("follows a command that a subagent left running after it reported, until it ends", async () => {
  const childId = "0b1f8d3e-7777-4a5b-8c7d-000000000001", dev = { id: "dev", name: "run_command", args: { CommandLine: "vite" }, task: "t1", startedAt: 150 }
  const old = { ...dev, id: "old", task: "t0", startedAt: 50 }
  let ended = false, reads = 0
  const h = harness({
    children: [{ id: childId, description: "Worker", status: "completed" }],
    transcript: (_id, state) => {
      reads++
      if (!state.seq++) state.running.push(old, dev)
      if (!ended || !state.running.length) return { items: [] }
      state.running = []
      return { items: [{ type: "tool", id: "dev", name: "Bash", kind: "command", summary: "vite", label: "Ran vite", result: { output: "", isError: false } }] }
    },
    pollMs: 5,
  })
  h.subagents.processStartedAt = 100
  h.subagents.sync("root-1", 200)
  const labels = () => h.byId(childId)?.items.flatMap((item) => (item.type === "tool" ? [item.label] : []))
  expect(labels()).toEqual(["Stopped vite"])
  expect(h.subagents.commandsRun).toBe(true)
  ended = true
  await until(() => labels()?.length === 2)
  expect(labels()).toEqual(["Stopped vite", "Ran vite"])
  const settled = reads
  await Bun.sleep(25)
  expect(reads).toBe(settled)
  expect([h.subagents.commandsRun, await h.subagents.worked()]).toEqual([false, false])
})

test("consumes pending launch metadata when tool_call_update delivers conversationId so sibling children stay isolated", () => {
  const id1 = "0b1f8d3e-4444-4a5b-8c7d-000000000001"
  const id2 = "0b1f8d3e-4444-4a5b-8c7d-000000000002"
  const h = harness()
  h.subagents.onToolCall(
    { toolCallId: "c1", title: "Run invoke_subagent", kind: "other", rawInput: { Role: "Auth Auditor", TypeName: "research", Prompt: "Check tokens" } },
    "root-1",
    100,
  )
  h.subagents.onToolCall(
    { toolCallId: "c1", title: "Run invoke_subagent", kind: "other", rawOutput: { conversationId: id1 } },
    "root-1",
    250,
  )
  h.setChildren([
    { id: id1, description: "Auth Auditor", type: "research", status: "running" },
    { id: id2, description: "Other Worker", status: "running" },
  ])
  h.subagents.sync("root-1", 300)
  expect(h.byId(id1)).toMatchObject({ id: id1, description: "Auth Auditor", type: "research", prompt: "Check tokens", startedAt: 100 })
  expect(h.byId(id2)?.prompt).toBeUndefined()
  expect(h.byId(id2)?.startedAt).toBe(300)
})

test("supports async hooks, skips transcript re-reads for settled subagents, queues mid-flight syncs, and drops results after stopRunning", async () => {
  const childId = "0b1f8d3e-5555-4a5b-8c7d-000000000001"
  const events: ThreadEvent[] = []
  let status: "running" | "completed" = "running"
  let transcriptReads = 0
  let releaseSecondChildren!: (snaps: ChildSnapshot[]) => void
  let childrenCalls = 0
  const subagents = new AntigravitySubagents(
    (e) => events.push(e),
    async () => {
      childrenCalls++
      if (childrenCalls === 2) {
        return new Promise<ChildSnapshot[]>((resolve) => (releaseSecondChildren = resolve))
      }
      return [{ id: childId, description: "Worker", status }]
    },
    async () => {
      transcriptReads++
      return { items: transcriptReads === 1 ? [{ type: "text", id: "t-1", text: "Working", done: true }] : [] }
    },
    50,
  )
  active.push(subagents)

  subagents.sync("root-async", 100)
  await Bun.sleep(10)
  expect(transcriptReads).toBe(1)

  status = "completed"
  subagents.sync("root-async", 200)
  subagents.sync("root-async", 250)
  releaseSecondChildren([{ id: childId, description: "Worker", status: "completed", endedAt: 220 }])
  await Bun.sleep(15)
  expect(transcriptReads).toBe(2)

  subagents.sync("root-async", 300)
  await Bun.sleep(10)
  expect(transcriptReads).toBe(2)

  childrenCalls = 1
  status = "running"
  subagents.sync("root-async", 400)
  const countAtStop = (subagents.stopRunning(450), events.length)
  releaseSecondChildren([{ id: "late-subagent", description: "Ghost", status: "running" }])
  await Bun.sleep(15)
  expect(events.length).toBe(countAtStop)
})
