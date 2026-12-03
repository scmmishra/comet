import type { ThreadItem, ThreadRow } from "@comet/protocol"
import { expect, test } from "bun:test"
import type { StepKind } from "@comet/protocol"
import { thought as thoughtStep, tool as toolStep } from "./agents/steps"
import { ThreadRows, threadRows } from "./thread-rows"

const user = (id: string, at?: number): ThreadItem => ({ type: "user", id, text: id, ...(at ? { at } : {}) })
const text = (id: string): ThreadItem => ({ type: "text", id, text: id, done: true })
const thought = (id: string): ThreadItem => thoughtStep(id, `${id}.`)
const tool = (id: string, done = true, kind: StepKind = "command"): ThreadItem => toolStep({ type: "tool", id, name: kind, summary: id, ...(done ? { result: { output: "", isError: false } } : {}) }, kind, id)
/** A finished tool call of `kind` on `target`, such as a read of a file. */
const did = (kind: StepKind, target: string, id = `${kind}:${target}:${Math.random()}`): ThreadItem => toolStep({ type: "tool", id, name: kind, summary: target, result: { output: "", isError: false } }, kind, target)
const summaryOf = (...steps: ThreadItem[]) => (threadRows([user("u1", 1000), ...steps, text("x")], true).find((row) => row.type === "group") as { summary: string }).summary

/** Each row's kind, with an item row named by its item's type. */
const kinds = (rows: readonly { type: string; id: string }[], items: readonly ThreadItem[]) =>
  rows.map((row) => (row.type === "item" ? items.find((item) => item.id === row.id)!.type : row.type))

const laidOut = (items: ThreadItem[], busy: boolean) => kinds(threadRows(items, busy), items)

test("a running turn opens with its head, merges thoughts and tools into groups, and keeps the last group live", () => {
  const rows = threadRows([user("u1", 1000), thought("t1"), tool("a"), thought("t2"), tool("b"), text("x"), thought("t3"), tool("c", false)], true)
  expect(rows.map((row) => row.type)).toEqual(["item", "working", "group", "item", "group"])
  expect(rows[1]).toEqual({ type: "working", id: "working:u1", since: 1000 })
  expect(rows[2]).toEqual({ type: "group", id: "group:t1", steps: ["t1", "a", "t2", "b"], live: false, summary: "Ran 2 commands" })
  expect(rows[4]).toEqual({ type: "group", id: "group:t3", steps: ["t3", "c"], live: true, summary: "Ran a command" })
})

test("a running turn with no steps yet shows only its head", () => {
  expect(laidOut([user("u1")], true)).toEqual(["user", "working"])
  // A head with no time to count from has no `since` key at all.
  expect(threadRows([user("u1")], true)[1]).toStrictEqual({ type: "working", id: "working:u1" })
  expect(threadRows([], true)).toStrictEqual([{ type: "working", id: "working:start" }])
})

test("folds work that comes before any message as a turn of its own", () => {
  const items = [tool("a"), text("b"), user("u1"), text("c")]
  expect(threadRows(items, false)).toEqual([
    { type: "fold", id: "fold:a", rows: [{ type: "group", id: "group:a", steps: ["a"], live: false, summary: "Ran a command" }], stopped: false },
    { type: "item", id: "b" },
    { type: "item", id: "u1" },
    { type: "item", id: "c" },
  ])
})

test("a finished turn folds everything before its answer, text included, and keeps errors and open requests out", () => {
  const items: ThreadItem[] = [
    user("u1"),
    tool("a"),
    text("mid"),
    { type: "error", id: "e", message: "boom" },
    tool("b"),
    text("answer"),
    { type: "result", id: "r", durationMs: 63_000, isError: false, stopped: true },
    user("u2"),
  ]
  const rows = threadRows(items, false)
  expect(kinds(rows, items)).toEqual(["user", "fold", "error", "text", "user"])
  expect(rows[1]).toMatchObject({ id: "fold:u1", durationMs: 63_000, stopped: true })
  const fold = rows[1] as Extract<ThreadRow, { type: "fold" }>
  expect(kinds(fold.rows, items)).toEqual(["group", "text", "group"])
  // Nothing in a finished turn still runs.
  expect(fold.rows.map((row) => row.type === "group" && row.live)).toEqual([false, false, false])
})

test("keeps a warning out of the fold, and folds a plain notice with the work", () => {
  const items: ThreadItem[] = [
    user("u1"),
    tool("a"),
    { type: "notice", id: "w", text: "Rate limited", warning: true },
    { type: "notice", id: "n", text: "Switched model", warning: false },
    tool("b"),
    text("answer"),
  ]
  const rows = threadRows(items, false)
  expect(kinds(rows, items)).toEqual(["user", "fold", "notice", "text"])
  expect(rows[2]).toEqual({ type: "item", id: "w" })
  expect(kinds((rows[1] as Extract<ThreadRow, { type: "fold" }>).rows, items)).toEqual(["group", "notice", "group"])
})

test("keeps a visual out of the fold, above the answer", () => {
  const items: ThreadItem[] = [user("u1"), tool("a"), { type: "visual", id: "v", parts: [{ type: "actions", options: ["Go on"] }] }, tool("b"), text("answer"), { type: "result", id: "r", durationMs: 1, isError: false }]
  expect(laidOut(items, true)).toEqual(["user", "working", "group", "visual", "group", "text"])
  expect(laidOut(items, false)).toEqual(["user", "fold", "visual", "text"])
})

test("keeps an answer in view when a visual follows it", () => {
  const visual: ThreadItem = { type: "visual", id: "v", parts: [{ type: "actions", options: ["Go on"] }] }
  expect(laidOut([user("u1"), tool("a"), text("answer"), visual, { type: "result", id: "r", durationMs: 1, isError: false }], false)).toEqual(["user", "fold", "text", "visual"])
  expect(laidOut([user("u1"), text("answer"), visual, text("more")], false)).toEqual(["user", "text", "visual", "text"])
})

test("a turn of text alone has nothing to fold", () => {
  expect(laidOut([user("u1"), text("hi")], false)).toEqual(["user", "text"])
})

test("keeps a turn's file summary under its answer, out of the fold", () => {
  const changes: ThreadItem = { type: "changes", id: "c", files: [{ path: "a.ts", status: "modified", additions: 1, deletions: 0 }] }
  expect(laidOut([user("u1"), tool("a"), text("answer"), { type: "result", id: "r", durationMs: 1000, isError: false }, changes], false)).toEqual(["user", "fold", "text", "changes"])
})

test("shows a permission request only while it waits, and Claude's questions never, as they show in the composer", () => {
  const permission = (answered?: boolean): ThreadItem => ({ type: "permission", id: "p", requestId: "p", tool: "Bash", kind: "command", detail: "ls", allowSession: true, ...(answered ? { answered } : {}) })
  const question: ThreadItem = { type: "question", id: "q", requestId: "q", questions: [] }
  const items = [user("u1"), tool("a"), permission(), question, text("answer")]
  const rows = threadRows(items, false)
  expect(kinds(rows, items)).toEqual(["user", "fold", "permission", "text"])
  expect(kinds((rows[1] as Extract<ThreadRow, { type: "fold" }>).rows, items)).toEqual(["group"])
  expect(laidOut([user("u1"), tool("a"), permission(true), question, text("answer")], false)).toEqual(["user", "fold", "text"])
})

test("keeps a compaction out of the fold, as a line in the thread", () => {
  const compaction: ThreadItem = { type: "compaction", id: "c", status: "done", preTokens: 180_000, postTokens: 32_000 }
  expect(laidOut([user("u1"), tool("a"), compaction, tool("b"), text("answer")], false)).toEqual(["user", "fold", "compaction", "text"])
})

test("shows a /compact turn as its compaction alone, running or done", () => {
  const compact: ThreadItem = { type: "user", id: "u2", text: "/compact keep the plan" }
  const running: ThreadItem = { type: "compaction", id: "c", status: "running" }
  expect(laidOut([user("u1"), text("hi"), compact, running], true)).toEqual(["user", "text", "compaction"])
  // Until the compaction starts, the message and its head show as for any turn.
  expect(laidOut([user("u1"), text("hi"), compact], true)).toEqual(["user", "text", "user", "working"])
  // A /compact that fails before it compacts keeps its message above the error.
  expect(laidOut([user("u1"), text("hi"), compact, { type: "error", id: "e", message: "boom" }], false)).toEqual(["user", "text", "user", "error"])
  const done: ThreadItem = { ...running, status: "done" } as ThreadItem
  expect(laidOut([user("u1"), text("hi"), compact, done, user("u3")], false)).toEqual(["user", "text", "compaction", "user"])
  // A message that only mentions compacting is an ordinary turn.
  expect(laidOut([{ type: "user", id: "u4", text: "/compactor docs" }, text("ok")], false)).toEqual(["user", "text"])
})

test("sends rows after every history, and after an event only when they change", () => {
  const rows = new ThreadRows()
  expect(rows.after({ type: "session.history", tabId: "t", items: [user("u1"), text("hi")] })).toEqual({ type: "session.rows", tabId: "t", rows: [{ type: "item", id: "u1" }, { type: "item", id: "hi" }] })
  // The same items again still answer, for a client that connects later.
  expect(rows.after({ type: "session.history", tabId: "t", items: [user("u1"), text("hi")] })).toBeDefined()
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "text.delta", id: "hi", delta: "!" } })).toBeUndefined()
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "item", item: { type: "text", id: "hi", text: "hi!", done: true } } })).toBeUndefined()
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "item", item: user("u2", 5) } })).toMatchObject({ rows: [{ id: "u1" }, { id: "hi" }, { id: "u2" }] })
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "status", busy: true } })).toMatchObject({ rows: [{}, {}, {}, { type: "working", id: "working:u2", since: 5 }] })
  expect(rows.after({ type: "settings", settings: undefined as never })).toBeUndefined()
})

test("lays the rows out again without the items an agent took back", () => {
  const rows = new ThreadRows()
  rows.after({ type: "session.history", tabId: "t", items: [user("u1"), text("refused"), text("answer")] })
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "items.remove", ids: ["refused"] } })).toEqual({ type: "session.rows", tabId: "t", rows: [{ type: "item", id: "u1" }, { type: "item", id: "answer" }] })
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "items.remove", ids: ["unknown"] } })).toBeUndefined()
})

test("updates an item in place, whatever its place, and starts an unknown tab idle", () => {
  const rows = new ThreadRows()
  rows.after({ type: "session.history", tabId: "t", items: [user("u1"), text("hi")] })
  // The first item changed, so its row stays once.
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "item", item: { type: "user", id: "u1", text: "edited" } } })).toBeUndefined()
  expect(rows.after({ type: "session.event", tabId: "new", event: { kind: "item", item: user("u1") } })).toEqual({ type: "session.rows", tabId: "new", rows: [{ type: "item", id: "u1" }] })
})

test("keeps a busy tab busy through events that do not say its status", () => {
  const rows = new ThreadRows()
  rows.after({ type: "session.history", tabId: "t", items: [user("u1"), text("hi")] })
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "status", busy: true } })).toBeDefined()
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "text.delta", id: "hi", delta: "!" } })).toBeUndefined()
})

test("forgets a closed tab's items", () => {
  const rows = new ThreadRows()
  rows.after({ type: "session.history", tabId: "t", items: [user("u1"), text("hi")] })
  rows.forget("t")
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "item", item: text("new") } })).toEqual({ type: "session.rows", tabId: "t", rows: [{ type: "item", id: "new" }] })
})

test("names a lone thought, one other action, and counts commands that repeat", () => {
  expect(summaryOf(thought("t1"))).toBe("Thought")
  expect(summaryOf(did("read", "a.ts"), did("command", "ls"), did("search", "x"))).toBe("Read a file, ran a command, and performed 1 other action")
  // Only files count once. A command run twice ran twice.
  expect(summaryOf(did("command", "ls"), did("command", "ls"))).toBe("Ran 2 commands")
  expect(summaryOf(did("edit", "a.ts"), did("edit", "a.ts"))).toBe("Changed a file")
})

test("sums a group by its two most important kinds, counting files once and thoughts not at all", () => {
  expect(summaryOf(did("read", "a.ts"), did("read", "b.ts"), did("read", "a.ts"), thought("t1"))).toBe("Read 2 files")
  expect(summaryOf(did("read", "a.ts"), did("command", "ls"), did("command", "pwd"))).toBe("Read a file and ran 2 commands")
  expect(summaryOf(did("search", "x"), did("read", "a.ts"), did("command", "ls"), did("web", "u"))).toBe("Read a file, ran a command, and performed 2 other actions")
  expect(summaryOf(thought("t1"), thought("t2"))).toBe("Thought (×2)")
})
