import { afterEach, expect, test } from "bun:test"
import type { Subagent, ThreadEvent, ThreadItem } from "@comet/protocol"
import type { ChildSnapshot, ChildTranscriptState } from "./children"
import { AntigravitySubagents } from "./subagents"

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

test("consumes pending launch metadata when tool_call_update delivers conversationId so sibling children stay isolated", () => {
  const id1 = "0b1f8d3e-4444-4a5b-8c7d-000000000001"
  const id2 = "0b1f8d3e-4444-4a5b-8c7d-000000000002"
  const h = harness()
  // Initial tool_call arrives before the child record or conversationId exists.
  h.subagents.onToolCall(
    { toolCallId: "c1", title: "Run invoke_subagent", kind: "other", rawInput: { Role: "Auth Auditor", TypeName: "research", Prompt: "Check tokens" } },
    "root-1",
    100,
  )
  // Tool call update delivers conversationId without repeating rawInput.
  h.subagents.onToolCall(
    { toolCallId: "c1", title: "Run invoke_subagent", kind: "other", rawOutput: { conversationId: id1 } },
    "root-1",
    250,
  )
  // An unrelated sibling child appearing on disk must not inherit c1's consumed pending prompt.
  h.setChildren([
    { id: id1, description: "Auth Auditor", type: "research", status: "running" },
    { id: id2, description: "Other Worker", status: "running" },
  ])
  h.subagents.sync("root-1", 300)
  expect(h.byId(id1)).toMatchObject({ id: id1, description: "Auth Auditor", type: "research", prompt: "Check tokens", startedAt: 100 })
  expect(h.byId(id2)?.prompt).toBeUndefined()
  expect(h.byId(id2)?.startedAt).toBe(300)
})
