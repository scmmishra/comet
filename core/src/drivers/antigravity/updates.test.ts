import { expect, test } from "bun:test"
import type { ThreadEvent } from "@comet/protocol"
import { acpToolReader, UpdateMapper } from "./tools"

const items = (events: ThreadEvent[]) => events.flatMap((event) => (event.kind === "item" ? [event.item] : []))

test("streams a message, and finishes it when a thought comes between", () => {
  const mapper = new UpdateMapper("/repo", acpToolReader)
  const [opened] = mapper.map({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } }, 1)
  expect(opened).toMatchObject({ kind: "item", item: { type: "text", text: "Hel", done: false } })
  const id = opened!.kind === "item" ? opened!.item.id : ""
  expect(mapper.map({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } }, 2)).toEqual([{ kind: "text.delta", id, delta: "lo" }])
  const [done, thinking] = mapper.map({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "**Plan** the work." } }, 3)
  expect(done).toEqual({ kind: "item", item: { type: "text", id, text: "Hello", done: true, at: 3 } })
  expect(thinking).toMatchObject({ kind: "item", item: { type: "thinking", text: "**Plan** the work.", label: "Plan" } })
})

test("grows one thought via deltas, and a usage update reads as context", () => {
  const mapper = new UpdateMapper("/repo", acpToolReader)
  const first = items(mapper.map({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Read the" } }, 1))[0]!
  expect(first).toMatchObject({ type: "thinking", text: "Read the", label: "Read the" })
  const second = mapper.map({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: " file." } }, 2)
  expect(second).toEqual([{ kind: "thought.delta", id: first.id, delta: " file.", label: "Read the file." }])
  expect(mapper.map({ sessionUpdate: "usage_update", used: 50_000, size: 200_000 }, 3)).toEqual([{ kind: "context", reading: { percent: 25, tokens: 50_000, maxTokens: 200_000 } }])
  expect(mapper.finish(4)).toEqual([])
  expect(mapper.map({ sessionUpdate: "usage_update", used: 0, size: 0 }, 5)).toEqual([])
  expect(mapper.map({ sessionUpdate: "usage_update", used: 250_000, size: 200_000 }, 6)).toEqual([{ kind: "context", reading: { percent: 100, tokens: 250_000, maxTokens: 200_000 } }])
  expect(mapper.map({ sessionUpdate: "usage_update", used: -5, size: 200_000 }, 7)).toEqual([{ kind: "context", reading: { percent: 0, tokens: -5, maxTokens: 200_000 } }])
})

test("shows nothing for a chunk that is not text", () => {
  const mapper = new UpdateMapper("/repo", acpToolReader)
  const image = { type: "image", data: "", mimeType: "image/png" } as const
  expect(mapper.map({ sessionUpdate: "agent_message_chunk", content: image }, 1)).toEqual([])
  expect(mapper.map({ sessionUpdate: "agent_thought_chunk", content: image }, 2)).toEqual([])
})

test("completes a tool call from its updates, keeping what earlier updates said", () => {
  const mapper = new UpdateMapper("/repo", acpToolReader)
  const started = items(mapper.map({ sessionUpdate: "tool_call", toolCallId: "t1", title: "npm test", kind: "execute", status: "pending", rawInput: { command: "cd app && npm test" } }, 1))
  expect(started).toEqual([{ type: "tool", id: "t1", name: "Bash", summary: "cd app && npm test", kind: "command", label: "Running npm" }])
  const done = items(mapper.map({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "ok" } }], title: null }, 2))
  expect(done).toEqual([{ type: "tool", id: "t1", name: "Bash", summary: "cd app && npm test", result: { output: "ok", isError: false }, kind: "command", label: "Ran npm" }])
  expect(mapper.call("t1")).toMatchObject({ toolCallId: "t1", title: "npm test", kind: "execute", status: "completed" })
  expect(mapper.call("t2")).toBeUndefined()
})

test("keeps a call's title when an update clears it", () => {
  const mapper = new UpdateMapper("/repo", acpToolReader)
  mapper.map({ sessionUpdate: "tool_call", toolCallId: "o1", title: "Open the browser", kind: "other", status: "in_progress" }, 1)
  const [done] = items(mapper.map({ sessionUpdate: "tool_call_update", toolCallId: "o1", status: "completed", title: null }, 2))
  expect(done).toMatchObject({ label: "Open the browser" })
})

test("ends the calls still open as failed, or only those never started while the agent lives", () => {
  const mapper = new UpdateMapper("/repo", acpToolReader)
  const start = (toolCallId: string, status?: "pending" | "in_progress" | "completed" | "failed") =>
    mapper.map({ sessionUpdate: "tool_call", toolCallId, title: toolCallId, kind: "other", ...(status ? { status } : {}) }, 1)
  start("unsure")
  start("pending", "pending")
  start("running", "in_progress")
  start("done", "completed")
  start("failed", "failed")
  const ended = (pendingOnly: boolean) => items(mapper.endTools("failed", pendingOnly)).map((tool) => tool.type === "tool" && [tool.id, tool.result?.isError])
  expect(ended(true)).toEqual([
    ["unsure", true],
    ["pending", true],
  ])
  expect(mapper.call("pending")?.status).toBe("failed")
  expect(ended(false)).toEqual([["running", true]])
  expect(ended(false)).toEqual([])
})

test("shows an edit with its file relative to the project and its diff", () => {
  const mapper = new UpdateMapper("/repo", acpToolReader)
  const [edit] = items(
    mapper.map(
      { sessionUpdate: "tool_call", toolCallId: "e1", title: "Edit main.ts", kind: "edit", status: "completed", content: [{ type: "diff", path: "/repo/src/main.ts", oldText: "a", newText: "b" }], rawOutput: "x".repeat(4100) },
      1,
    ),
  )
  expect(edit).toMatchObject({ name: "Edit", summary: "src/main.ts", file: "src/main.ts", edits: [{ before: "a", after: "b" }], kind: "edit", label: "Edited src/main.ts" })
  expect(edit?.type === "tool" && edit.result).toEqual({ output: `${"x".repeat(4000)}\n…`, isError: false })
})

test("shows a failed edit as failed, with its error and without the diff it never applied", () => {
  const mapper = new UpdateMapper("/repo", acpToolReader)
  const call = { toolCallId: "e1", title: "Edit main.ts", kind: "edit" as const, locations: [{ path: "/repo/src/main.ts" }] }
  mapper.map({ sessionUpdate: "tool_call", ...call, status: "in_progress", content: [{ type: "diff", path: "/repo/src/main.ts", oldText: "a", newText: "b" }] }, 1)
  const error = "target content not found in the file"
  const [edit] = items(mapper.map({ sessionUpdate: "tool_call_update", ...call, status: "failed", rawOutput: error }, 2))
  expect(edit).toMatchObject({ name: "Edit", file: "src/main.ts", kind: "edit", label: "Failed to edit src/main.ts", result: { output: error, isError: true } })
  expect(edit).not.toHaveProperty("edits")
})

test("names reads, searches, fetches and other tools by ACP's kind", () => {
  const mapper = new UpdateMapper("/repo", acpToolReader)
  const labels = [
    { toolCallId: "r", title: "Read", kind: "read" as const, locations: [{ path: "/repo/a.ts" }] },
    { toolCallId: "s", title: "grep foo", kind: "search" as const },
    { toolCallId: "f", title: "https://example.com", kind: "fetch" as const },
    { toolCallId: "o", title: "Open the browser", kind: "other" as const },
  ].map((call) => items(mapper.map({ sessionUpdate: "tool_call", ...call }, 1))[0])
  expect(labels.map((tool) => tool?.type === "tool" && [tool.kind, tool.label])).toEqual([
    ["read", "Read a.ts"],
    ["search", "Searched grep foo"],
    ["web", "Fetched https://example.com"],
    ["other", "Open the browser"],
  ])
})

const chunk = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }) as const
const thoughtChunk = (text: string) => ({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }) as const
const call = (toolCallId: string, status: "in_progress" | "completed" = "in_progress") => ({ sessionUpdate: "tool_call", toolCallId, title: "sleep 20", kind: "execute", status, rawInput: { command: "sleep 20" } }) as const
const callUpdate = (toolCallId: string, status: "in_progress" | "completed") => ({ sessionUpdate: "tool_call_update", toolCallId, status }) as const

function thread(...updates: Parameters<UpdateMapper["map"]>[0][]) {
  const mapper = new UpdateMapper("/repo", acpToolReader)
  const shown = new Map<string, string>()
  for (const event of [...updates.flatMap((update) => mapper.map(update, 1)), ...mapper.finish(2)]) {
    if (event.kind === "text.delta" || event.kind === "thought.delta") shown.set(event.id, shown.get(event.id) + event.delta)
    if (event.kind === "item") shown.set(event.item.id, event.item.type === "tool" ? event.item.label : event.item.type === "text" || event.item.type === "thinking" ? (event.item.text ?? "") : event.item.type)
  }
  return [...shown.values()]
}

test("an update of a known call does not split the reply or the thought being written", () => {
  for (const status of ["in_progress", "completed"] as const) {
    const label = status === "completed" ? "Ran sleep" : "Running sleep"
    expect(thread(call("t1"), chunk("Use `np"), callUpdate("t1", status), chunk("m test`"))).toEqual([label, "Use `npm test`"])
    expect(thread(call("t1"), thoughtChunk("Read"), callUpdate("t1", status), thoughtChunk(" it."))).toEqual([label, "Read it."])
  }
})

test("a new call still ends the reply, whichever update names it first", () => {
  expect(thread(chunk("First."), call("t1", "completed"), chunk("Second."))).toEqual(["First.", "Ran sleep", "Second."])
  expect(thread(chunk("First."), callUpdate("t1", "completed"), chunk("Second.")).filter((shown) => shown.endsWith("."))).toEqual(["First.", "Second."])
})

test("text after a reply's end is a reply of its own, and the ended one can still be taken back until then", () => {
  const mapper = new UpdateMapper("/repo", acpToolReader)
  const first = items(mapper.map(chunk("First."), 1))[0]!
  mapper.endReply()
  const shown = items(mapper.map(chunk("Second."), 2))
  expect(shown).toMatchObject([{ id: first.id, text: "First.", done: true, at: 2 }, { type: "text", text: "Second.", done: false }])
  const second = shown[1]!
  mapper.endReply()
  expect(mapper.map({ sessionUpdate: "usage_update", used: 1, size: 10 }, 3)).toHaveLength(1)
  expect(mapper.dropText((text) => text === "Other.")).toEqual([])
  expect(mapper.dropText((text) => text === "Second.")).toEqual([{ kind: "items.remove", ids: [second.id] }])
  expect(mapper.dropText(() => true)).toEqual([])
})

test("a thought after a reply's end is a thought of its own", () => {
  const mapper = new UpdateMapper("/repo", acpToolReader)
  const first = items(mapper.map(thoughtChunk("Read it."), 1))[0]!
  mapper.endReply()
  const second = items(mapper.map(thoughtChunk("Then fix it."), 2))[0]!
  expect(second).toMatchObject({ type: "thinking", text: "Then fix it." })
  expect(second.id).not.toBe(first.id)
})

test("maps ACP compaction_update and compaction_summary_chunk into compaction items and settles open ones", () => {
  const mapper = new UpdateMapper("/repo", acpToolReader)
  mapper.map({ sessionUpdate: "usage_update", used: 120_000, size: 200_000 }, 1)
  mapper.map(chunk("Before."), 2)
  const started = items(mapper.map({ sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" }, 3))
  expect(started).toMatchObject([
    { type: "text", text: "Before.", done: true, at: 3 },
    { type: "compaction", id: "compaction:c1", status: "running", preTokens: 120_000 },
  ])
  expect(items(mapper.map({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" }, 4))).toEqual([
    { type: "compaction", id: "compaction:c1", status: "done", preTokens: 120_000 },
  ])
  expect(mapper.takeLastTokens()).toBeUndefined()
  expect(items(mapper.map({ sessionUpdate: "compaction_summary_chunk", compactionId: "c2", content: { type: "text", text: "Summary..." } }, 5))).toEqual([
    { type: "compaction", id: "compaction:c2", status: "running" },
  ])
  expect(items(mapper.map({ sessionUpdate: "compaction_summary_chunk", compactionId: "c2", content: { type: "text", text: " more" } }, 6))).toEqual([])
  expect(items(mapper.endCompactions("stopped"))).toEqual([{ type: "compaction", id: "compaction:c2", status: "stopped" }])
  expect(items(mapper.endCompactions("failed"))).toEqual([])
  expect(items(mapper.map({ sessionUpdate: "compaction_update", compactionId: "c3", status: "failed", error: "Quota exceeded" }, 7))).toEqual([
    { type: "compaction", id: "compaction:c3", status: "failed", error: "Quota exceeded" },
  ])
  expect(items(mapper.map({ sessionUpdate: "compaction_update", compactionId: "c4", status: "cancelled" }, 8))).toEqual([
    { type: "compaction", id: "compaction:c4", status: "stopped" },
  ])
})

test("clearClosed prunes completed/failed tools and finished compactions while preserving open ones", () => {
  const mapper = new UpdateMapper("/repo", acpToolReader)
  mapper.map({ sessionUpdate: "tool_call", toolCallId: "done", title: "Done", kind: "execute", status: "completed" }, 1)
  mapper.map({ sessionUpdate: "tool_call", toolCallId: "err", title: "Err", kind: "execute", status: "failed" }, 2)
  mapper.map({ sessionUpdate: "tool_call", toolCallId: "open", title: "Open", kind: "execute", status: "in_progress" }, 3)
  mapper.map({ sessionUpdate: "compaction_update", compactionId: "c-done", status: "completed" }, 4)
  mapper.map({ sessionUpdate: "compaction_update", compactionId: "c-run", status: "in_progress" }, 5)

  mapper.clearClosed()
  expect(mapper.call("done")).toBeUndefined()
  expect(mapper.call("err")).toBeUndefined()
  expect(mapper.call("open")?.toolCallId).toBe("open")

  expect(items(mapper.endTools("stopped"))).toMatchObject([{ id: "open" }])
  expect(mapper.endTools("stopped")).toEqual([])
  expect(items(mapper.endCompactions("stopped"))).toMatchObject([{ id: "compaction:c-run", status: "stopped" }])

  mapper.clearClosed()
  expect(mapper.call("open")).toBeUndefined()
  expect(mapper.endCompactions("stopped")).toEqual([])
})
