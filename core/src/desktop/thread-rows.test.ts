import type { StepGroup, ThreadItem, ThreadRow } from "@comet/protocol"
import { describe, expect, test } from "bun:test"
import type { StepKind, ThreadEvent } from "@comet/protocol"
import { thought as thoughtStep, tool as toolStep } from "../engine/steps"
import { ThreadRows, threadRows } from "./thread-rows"

const user = (id: string, at?: number): ThreadItem => ({ type: "user", id, text: id, ...(at ? { at } : {}) })
const text = (id: string): ThreadItem => ({ type: "text", id, text: id, done: true })
const thought = (id: string): ThreadItem => thoughtStep(id, `${id}.`)
const tool = (id: string, done = true, kind: StepKind = "command"): ThreadItem => toolStep({ type: "tool", id, name: kind, summary: id, ...(done ? { result: { output: "", isError: false } } : {}) }, kind, id)
const did = (kind: StepKind, target: string, id = `${kind}:${target}:${Math.random()}`): ThreadItem => toolStep({ type: "tool", id, name: kind, summary: target, result: { output: "", isError: false } }, kind, target)
const groupOf = (...steps: ThreadItem[]) => threadRows([user("u1", 1000), ...steps], true).find((row) => row.type === "group") as StepGroup
const summaryOf = (...steps: ThreadItem[]) => groupOf(...steps).summary

const kinds = (rows: readonly { type: string; id: string }[], items: readonly ThreadItem[]) =>
  rows.map((row) => (row.type === "item" ? items.find((item) => item.id === row.id)!.type : row.type))

const laidOut = (items: ThreadItem[], busy: boolean) => kinds(threadRows(items, busy), items)

test("a running turn opens with its head, merges thoughts and tools into groups, and keeps the last group live", () => {
  const rows = threadRows([user("u1", 1000), thought("t1"), tool("a"), thought("t2"), tool("b"), text("x"), thought("t3"), tool("c", false)], true)
  expect(rows.map((row) => row.type)).toEqual(["item", "working", "group", "item", "group"])
  expect(rows[1]).toEqual({ type: "working", id: "working:u1", since: 1000 })
  expect(rows[2]).toEqual({ type: "group", id: "group:t1", steps: ["t1", "a", "t2", "b"], live: false, summary: "Ran 2 commands", kind: "command" })
  expect(rows[4]).toEqual({ type: "group", id: "group:t3", steps: ["t3", "c"], live: true, summary: "Ran a command", kind: "command" })
})

test("a running turn with no steps yet shows only its head", () => {
  expect(laidOut([user("u1")], true)).toEqual(["user", "working"])
  expect(threadRows([user("u1")], true)[1]).toStrictEqual({ type: "working", id: "working:u1" })
  expect(threadRows([], true)).toStrictEqual([{ type: "working", id: "working:start" }])
})

test("folds work that comes before any message as a turn of its own", () => {
  const items = [tool("a"), text("b"), user("u1"), text("c")]
  expect(threadRows(items, false)).toEqual([
    { type: "fold", id: "fold:a", rows: [{ type: "item", id: "a" }], stopped: false },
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
  expect(kinds(fold.rows, items)).toEqual(["tool", "text", "tool"])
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
  expect(kinds((rows[1] as Extract<ThreadRow, { type: "fold" }>).rows, items)).toEqual(["tool", "notice", "tool"])
})

test("keeps a visual out of the fold, above the answer", () => {
  const items: ThreadItem[] = [user("u1"), tool("a"), { type: "visual", id: "v", parts: [{ type: "actions", options: ["Go on"] }] }, tool("b"), text("answer"), { type: "result", id: "r", durationMs: 1, isError: false }]
  expect(laidOut(items, true)).toEqual(["user", "working", "tool", "visual", "tool", "text"])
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

test("leaves requests out of the rows, waiting or answered, as they show in the composer", () => {
  const permission = (answered?: boolean): ThreadItem => ({ type: "permission", id: "p", requestId: "p", tool: "Bash", kind: "command", detail: "ls", allowSession: true, ...(answered ? { answered } : {}) })
  const question: ThreadItem = { type: "question", id: "q", requestId: "q", questions: [] }
  for (const answered of [false, true]) {
    const items = [user("u1"), tool("a"), permission(answered), question, tool("b"), text("answer")]
    const rows = threadRows(items, false)
    expect(kinds(rows, items)).toEqual(["user", "fold", "text"])
    expect((rows[1] as Extract<ThreadRow, { type: "fold" }>).rows).toMatchObject([{ type: "group", steps: ["a", "b"] }])
  }
})

test("keeps a compaction out of the fold, as a line in the thread", () => {
  const compaction: ThreadItem = { type: "compaction", id: "c", status: "done", preTokens: 180_000, postTokens: 32_000 }
  expect(laidOut([user("u1"), tool("a"), compaction, tool("b"), text("answer")], false)).toEqual(["user", "fold", "compaction", "text"])
  expect(laidOut([user("u1"), tool("a"), text("answer"), compaction], false)).toEqual(["user", "fold", "text", "compaction"])
  expect(laidOut([user("u1"), text("answer"), compaction], false)).toEqual(["user", "text", "compaction"])
})

test("a handoff ends the turn before it, whose answer stays in view, and stands alone", () => {
  const handoff: ThreadItem = { type: "handoff", id: "h", from: { agent: "claude" }, to: { agent: "codex" } }
  expect(laidOut([user("u1"), tool("a"), text("answer"), handoff], false)).toEqual(["user", "fold", "text", "handoff"])
  expect(laidOut([user("u1"), tool("a"), text("answer"), handoff, user("u2"), tool("b")], true)).toEqual(["user", "fold", "text", "handoff", "user", "working", "group"])
})

test("shows a /compact turn as its compaction alone, running or done", () => {
  const compact: ThreadItem = { type: "user", id: "u2", text: "/compact keep the plan" }
  const running: ThreadItem = { type: "compaction", id: "c", status: "running" }
  expect(laidOut([user("u1"), text("hi"), compact, running], true)).toEqual(["user", "text", "compaction"])
  expect(laidOut([user("u1"), text("hi"), compact], true)).toEqual(["user", "text", "user", "working"])
  expect(laidOut([user("u1"), text("hi"), compact, { type: "error", id: "e", message: "boom" }], false)).toEqual(["user", "text", "user", "error"])
  const done: ThreadItem = { ...running, status: "done" } as ThreadItem
  expect(laidOut([user("u1"), text("hi"), compact, done, user("u3")], false)).toEqual(["user", "text", "compaction", "user"])
  expect(laidOut([user("u1"), text("hi"), { type: "user", id: "u2b", text: " /Compact " }, done], false)).toEqual(["user", "text", "compaction"])
  expect(laidOut([{ type: "user", id: "u4", text: "/compactor docs" }, text("ok")], false)).toEqual(["user", "text"])
})

test("embeds rows into session.history in prepare(), emits incremental session.rows.patch, and matches full layout", () => {
  const rows = new ThreadRows()
  const prepared = rows.prepare({ type: "session.history", tabId: "t", items: [user("u1"), text("hi")] })
  expect(prepared).toEqual({ type: "session.history", tabId: "t", items: [user("u1"), text("hi")], rows: [{ type: "item", id: "u1" }, { type: "item", id: "hi" }] })
  expect(rows.after(prepared)).toBeUndefined()
  expect(rows.after({ type: "session.history", tabId: "t", items: [user("u1"), text("hi")] })).toEqual({ type: "session.rows", tabId: "t", rows: [{ type: "item", id: "u1" }, { type: "item", id: "hi" }] })
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "text.delta", id: "hi", delta: "!" } })).toBeUndefined()
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "item", item: { type: "text", id: "hi", text: "hi!", done: true } } })).toBeUndefined()
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "item", item: user("u2", 5) } })).toEqual({ type: "session.rows.patch", tabId: "t", from: 2, rows: [{ type: "item", id: "u2" }] })
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "status", busy: true } })).toEqual({ type: "session.rows.patch", tabId: "t", from: 3, rows: [{ type: "working", id: "working:u2", since: 5 }] })
  expect(rows.after({ type: "settings", settings: undefined as never })).toBeUndefined()
})

test("prefix cache across multi-turn live events, /compact, and removals matches uncached threadRows", () => {
  const apply = (items: ThreadItem[], busy: boolean, msg: ReturnType<ThreadRows["after"]>, current: readonly ThreadRow[]): readonly ThreadRow[] => {
    if (!msg) return current
    if (msg.type === "session.rows") return msg.rows
    if (msg.type === "session.rows.patch") return [...current.slice(0, msg.from), ...msg.rows]
    return current
  }
  const incremental = new ThreadRows()
  let tracked: ThreadItem[] = []
  let busy = false
  let laid: readonly ThreadRow[] = []

  const step = (event: { kind: "item"; item: ThreadItem } | { kind: "items.remove"; ids: readonly string[] } | { kind: "status"; busy: boolean }) => {
    if (event.kind === "item") {
      const i = tracked.findIndex((x) => x.id === event.item.id)
      if (i === -1) tracked = [...tracked, event.item]
      else tracked = tracked.map((x, idx) => (idx === i ? event.item : x))
    } else if (event.kind === "items.remove") {
      const gone = new Set(event.ids)
      tracked = tracked.filter((x) => !gone.has(x.id))
    } else {
      busy = event.busy
    }
    laid = apply(tracked, busy, incremental.after({ type: "session.event", tabId: "t", event }), laid)
    expect(laid).toEqual(threadRows(tracked, busy))
  }

  step({ kind: "status", busy: true })
  step({ kind: "item", item: user("u1", 10) })
  step({ kind: "item", item: tool("a") })
  step({ kind: "item", item: text("r1") })
  step({ kind: "status", busy: false })
  step({ kind: "item", item: { type: "user", id: "u2", text: "/compact", at: 20 } })
  step({ kind: "status", busy: true })
  step({ kind: "item", item: { type: "compaction", id: "c1", status: "done" } })
  step({ kind: "status", busy: false })
  step({ kind: "item", item: user("u3", 30) })
  step({ kind: "item", item: tool("b", false) })
  step({ kind: "item", item: tool("b", true) })
  step({ kind: "items.remove", ids: ["c1"] })
  step({ kind: "item", item: { type: "user", id: "u1", text: "edited u1" } })
})

test("lays the rows out again without the items an agent took back", () => {
  const rows = new ThreadRows()
  rows.after({ type: "session.history", tabId: "t", items: [user("u1"), text("refused"), text("answer")] })
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "items.remove", ids: ["refused"] } })).toEqual({ type: "session.rows.patch", tabId: "t", from: 1, rows: [{ type: "item", id: "answer" }] })
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "items.remove", ids: ["unknown"] } })).toBeUndefined()
})

test("updates an item in place, whatever its place, and starts an unknown tab idle", () => {
  const rows = new ThreadRows()
  rows.after({ type: "session.history", tabId: "t", items: [user("u1"), text("hi")] })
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
  expect(summaryOf(did("command", "ls"), did("command", "ls"))).toBe("Ran 2 commands")
  expect(summaryOf(did("edit", "a.ts"), did("edit", "a.ts"))).toBe("Changed a file")
})

test("sums a group by its two most important kinds, counting files once and thoughts not at all", () => {
  expect(summaryOf(did("read", "a.ts"), did("read", "b.ts"), did("read", "a.ts"), thought("t1"))).toBe("Read 2 files")
  expect(summaryOf(did("read", "a.ts"), did("command", "ls"), did("command", "pwd"))).toBe("Read a file and ran 2 commands")
  expect(summaryOf(did("search", "x"), did("read", "a.ts"), did("command", "ls"), did("web", "u"))).toBe("Read a file, ran a command, and performed 2 other actions")
  expect(summaryOf(thought("t1"), thought("t2"))).toBe("Thought (×2)")
})

test("gives a group the kind its tools share, a thought's when it has none, and other when they differ", () => {
  expect(groupOf(thought("t1"), thought("t2")).kind).toBe("thought")
  expect(groupOf(thought("t1"), did("read", "a.ts"), did("read", "b.ts")).kind).toBe("read")
  expect(groupOf(did("read", "a.ts"), did("command", "ls")).kind).toBe("other")
})

test("a live group of one step becomes that step's own row when it closes, and a longer one stays a group", () => {
  const run = (...items: ThreadItem[]) => {
    const rows = new ThreadRows(), send = (event: ThreadEvent) => rows.after({ type: "session.event", tabId: "t", event })
    send({ kind: "item", item: user("u1") }); send({ kind: "status", busy: true })
    return items.map((item) => send({ kind: "item", item })).at(-1)
  }
  expect(run(tool("a"))).toMatchObject({ from: 2, rows: [{ type: "group", id: "group:a", live: true }] })
  expect(run(tool("a"), text("x"))).toEqual({ type: "session.rows.patch", tabId: "t", from: 2, rows: [{ type: "item", id: "a" }, { type: "item", id: "x" }] })
  expect(run(tool("a"), tool("b"), text("x"))).toMatchObject({ from: 2, rows: [{ type: "group", id: "group:a", steps: ["a", "b"], live: false }, { type: "item", id: "x" }] })
})

test("a finished group that loses all but one step becomes that step's row", () => {
  const rows = new ThreadRows()
  rows.after({ type: "session.history", tabId: "t", items: [user("u1"), tool("a"), tool("b"), text("x")] })
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "items.remove", ids: ["a"] } })).toMatchObject({ from: 1, rows: [{ type: "fold", id: "fold:u1", rows: [{ type: "item", id: "b" }] }, { type: "item", id: "x" }] })
})

describe("a short sign-off after an answer", () => {
  const answer = "Closed #25391, #24213 and #16016 as fixed, plus #16252 since it no longer occurs, each with a comment that says why. #25623 was already closed, and #25632 now has main merged in at 0a511f7."
  const said = (id: string, body: string): ThreadItem => ({ type: "text", id, text: body, done: true })
  const done: ThreadItem = { type: "result", id: "r", durationMs: 1, isError: false }
  const turn = (...items: ThreadItem[]) => laidOut([user("u1"), tool("a"), ...items, said("end", "Pushed."), done], false)

  test("keeps the answer in view, above the sign-off, with the work around it folded", () => {
    const items = [user("u1"), tool("a"), said("answer", answer), tool("push"), said("end", "Pushed."), done]
    const rows = threadRows(items, false)
    expect(rows.slice(1)).toEqual([
      { type: "fold", id: "fold:u1", rows: [{ type: "group", id: "group:a", steps: ["a", "push"], live: false, summary: "Ran 2 commands", kind: "command" }], durationMs: 1, stopped: false },
      { type: "item", id: "answer" },
      { type: "item", id: "end" },
    ])
    expect(turn(said("answer", answer), thought("t"), tool("b"), said("note", "The push is up."), tool("c"))).toEqual(["user", "fold", "text", "text"])
  })

  test("folds the answer as before when the sign-off is not what hid it", () => {
    const cases: Record<string, ThreadItem[]> = {
      "too many tools ran in between": [said("answer", answer), tool("b"), tool("c"), tool("d"), tool("e"), tool("f")],
      "the answer is short": [said("answer", "I found the bug in the login form and fixed it."), tool("b")],
      "something else came between": [said("answer", answer), { type: "notice", id: "n", text: "Switched model", warning: false }, tool("b")],
    }
    for (const [name, items] of Object.entries(cases)) expect(turn(...items), name).toEqual(["user", "fold", "text"])
  })

  test("keeps nothing more when the last reply is long or structured, or ends with a visual", () => {
    const visual: ThreadItem = { type: "visual", id: "v", parts: [{ type: "actions", options: ["Go on"] }] }
    const last = (...end: ThreadItem[]) => laidOut([user("u1"), said("answer", answer), tool("b"), ...end, done], false)
    expect(last(said("end", `### Done\n\nPushed.`))).toEqual(["user", "fold", "text"])
    expect(last(said("end", "- one\n- two"))).toEqual(["user", "fold", "text"])
    expect(last(said("end", "Pushed. ".repeat(40)))).toEqual(["user", "fold", "text"])
    expect(last(said("end", "Pushed."), visual)).toEqual(["user", "fold", "text", "visual"])
  })

  test("tells the two apart by their lengths, without the space around them", () => {
    const answerShows = (answerLength: number, signOffLength: number) =>
      laidOut([user("u1"), said("answer", `\n ${"a".repeat(answerLength)} \n`), tool("b"), said("end", `  ${"s".repeat(signOffLength)}\n\n`), done], false).length === 4
    expect([answerShows(180, 120), answerShows(179, 10), answerShows(180, 121)]).toEqual([true, false, false])
    expect([answerShows(390, 260), answerShows(389, 260), answerShows(5000, 261)]).toEqual([true, false, false])
  })

  test("follows a text that grows after the turn ended", () => {
    const rows = new ThreadRows(), send = (item: ThreadItem) => rows.after({ type: "session.event", tabId: "t", event: { kind: "item", item } })
    rows.after({ type: "session.history", tabId: "t", items: [user("u1"), said("answer", "Closed"), tool("b"), said("end", "Pushed."), done] })
    expect(send(said("answer", answer))).toMatchObject({ rows: [{ type: "fold", rows: [{ id: "b" }] }, { id: "answer" }, { id: "end" }] })
    expect(send(said("end", "Pushed. ".repeat(40)))).toMatchObject({ rows: [{ type: "fold", rows: [{ id: "answer" }, { id: "b" }] }, { id: "end" }] })
  })
})

test("holds no message and no output of a thread", () => {
  const long = "x".repeat(10_000)
  const items: ThreadItem[] = [
    { type: "user", id: "u", text: long, images: [{ mediaType: "image/png", data: long }] },
    { ...thoughtStep("th", long), label: long },
    { type: "tool", id: "read", name: "Read", summary: long, file: "a.ts", kind: "read", label: long, result: { output: long, isError: false } },
    { type: "tool", id: "edit", name: "Edit", summary: "b.ts", edits: [{ before: long, after: long }], kind: "edit", label: long },
    { type: "tool", id: "run", name: "Bash", summary: long, kind: "command", label: long, result: { output: long, isError: false } },
    { type: "permission", id: "p", requestId: "p", tool: "Bash", kind: "command", detail: long, allowSession: true },
    { type: "question", id: "q", requestId: "q", questions: [{ header: long, question: long, options: [], multiSelect: false }] },
    { type: "compaction", id: "c", status: "failed", error: long },
    { type: "error", id: "e", message: long },
    { type: "notice", id: "n", text: long, warning: true },
    { type: "visual", id: "v", parts: [{ type: "markdown", text: long }] },
    { type: "text", id: "x", text: long, done: true },
    { type: "result", id: "r", durationMs: 1, isError: false, output: long },
    { type: "changes", id: "f", files: [{ path: long, status: "modified", additions: 1, deletions: 0 }] },
  ]
  const longest = (value: unknown): number =>
    typeof value === "string" ? value.length
      : value instanceof Map || value instanceof Set ? Math.max(0, ...[...value].map(longest))
        : value && typeof value === "object" ? Math.max(0, ...Object.values(value).map(longest)) : 0
  expect(items.filter((item) => longest(item) < long.length)).toEqual([])

  const rows = new ThreadRows()
  rows.seedRows("loaded", items)
  rows.after({ type: "session.event", tabId: "live", event: { kind: "status", busy: true } })
  for (const item of items) rows.after({ type: "session.event", tabId: "live", event: { kind: "item", item } })
  expect(longest(rows)).toBeLessThan(100)
})

test("live incremental updates never mutate previously emitted StepGroup objects and skip non-structural updates", () => {
  const rows = new ThreadRows()
  const history = rows.after({ type: "session.history", tabId: "t", items: [user("u1", 1000)] })
  expect(history).toEqual({ type: "session.rows", tabId: "t", rows: [{ type: "item", id: "u1" }] })
  const working = rows.after({ type: "session.event", tabId: "t", event: { kind: "status", busy: true } })
  expect(working).toEqual({ type: "session.rows.patch", tabId: "t", from: 1, rows: [{ type: "working", id: "working:u1", since: 1000 }] })

  const step1 = rows.after({ type: "session.event", tabId: "t", event: { kind: "item", item: tool("cmd1", false, "command") } }) as Extract<import("@comet/protocol").CoreMessage, { type: "session.rows.patch" }>
  expect(step1.type).toBe("session.rows.patch")
  expect(step1.from).toBe(2)
  const firstGroupSnapshot = step1.rows[0] as Extract<ThreadRow, { type: "group" }>
  expect(firstGroupSnapshot).toEqual({ type: "group", id: "group:cmd1", steps: ["cmd1"], live: true, summary: "Ran a command", kind: "command" })

  const noOp = rows.after({ type: "session.event", tabId: "t", event: { kind: "item", item: tool("cmd1", true, "command") } })
  expect(noOp).toBeUndefined()

  const step2 = rows.after({ type: "session.event", tabId: "t", event: { kind: "item", item: did("read", "src/a.ts", "r1") } }) as Extract<import("@comet/protocol").CoreMessage, { type: "session.rows.patch" }>
  expect(step2.from).toBe(2)
  const secondGroupSnapshot = step2.rows[0] as Extract<ThreadRow, { type: "group" }>
  expect(secondGroupSnapshot).toEqual({ type: "group", id: "group:cmd1", steps: ["cmd1", "r1"], live: true, summary: "Ran a command and read a file", kind: "other" })
  expect(firstGroupSnapshot).toEqual({ type: "group", id: "group:cmd1", steps: ["cmd1"], live: true, summary: "Ran a command", kind: "command" })

  const afterStep = rows.after({ type: "session.event", tabId: "t", event: { kind: "item", item: text("txt1") } }) as Extract<import("@comet/protocol").CoreMessage, { type: "session.rows.patch" }>
  expect(afterStep.from).toBe(2)
  expect(afterStep.rows).toEqual([
    { type: "group", id: "group:cmd1", steps: ["cmd1", "r1"], live: false, summary: "Ran a command and read a file", kind: "other" },
    { type: "item", id: "txt1" },
  ])
  expect(secondGroupSnapshot).toEqual({ type: "group", id: "group:cmd1", steps: ["cmd1", "r1"], live: true, summary: "Ran a command and read a file", kind: "other" })
})

test("incremental ThreadRows matches threadRows(items, busy) after every single event across 350 randomized operations", () => {
  let seed = 0x51a7beef
  const rand = (n: number) => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed % n
  }
  const KINDS: readonly StepKind[] = ["command", "edit", "read", "search", "web", "other"]
  const tracker = new ThreadRows()
  let truthItems: ThreadItem[] = []
  let truthBusy = false
  let clientRows: ThreadRow[] = []
  let nextId = 0

  const applyMessage = (msg: ReturnType<ThreadRows["after"]>) => {
    if (!msg) return
    if (msg.type === "session.rows") clientRows = msg.rows.map((r) => structuredClone(r))
    else if (msg.type === "session.rows.patch") clientRows = [...clientRows.slice(0, msg.from), ...msg.rows.map((r) => structuredClone(r))]
  }

  applyMessage(tracker.after({ type: "session.history", tabId: "fuzz", items: [] }))

  const makeItem = (id: string, kindRoll = rand(12)): ThreadItem => {
    switch (kindRoll) {
      case 0: return rand(4) === 0 ? { type: "user", id, text: "/compact keep state", at: 1000 + nextId } : user(id, rand(2) ? 1000 + nextId : undefined)
      case 1: return { type: "handoff", id, from: { agent: "codex", model: "gpt" }, to: { agent: "claude", model: "sonnet" } }
      case 2: return thoughtStep(id, `Thinking ${id}`)
      case 3:
      case 4:
      case 5: {
        const k = KINDS[rand(KINDS.length)]!
        const file = k === "read" || k === "edit" ? `file-${rand(3)}.ts` : undefined
        return toolStep({ type: "tool", id, name: k, summary: file ?? `cmd-${rand(4)}`, ...(file ? { file } : {}), ...(rand(2) ? { result: { output: "ok", isError: false } } : {}) }, k, file ?? `cmd-${rand(4)}`)
      }
      case 6: return { type: "text", id, text: rand(3) === 0 ? "word ".repeat(50) : `reply ${id}`, done: rand(2) === 1 }
      case 7: return { type: "visual", id, parts: [{ type: "actions", options: ["ok"] }] }
      case 8: return rand(2) === 0 ? { type: "error", id, message: `err ${id}` } : { type: "notice", id, text: `note ${id}`, warning: rand(2) === 1 }
      case 9: return rand(2) === 0
        ? { type: "permission", id, requestId: id, tool: "Bash", kind: "command", detail: "ls", allowSession: false, ...(rand(2) ? { answered: true } : {}) }
        : { type: "question", id, requestId: id, questions: [] }
      case 10: return { type: "compaction", id, status: rand(2) ? "done" : "running" }
      default: return rand(2) === 0 ? { type: "result", id, durationMs: 42, isError: false, ...(rand(2) ? { stopped: true } : {}) } : { type: "changes", id, files: [{ path: "a.ts", additions: 1, deletions: 0, status: "modified" }] }
    }
  }

  for (let step = 0; step < 350; step++) {
    const op = rand(10)
    if (op < 5 || truthItems.length === 0) {
      const id = `item-${++nextId}`
      const item = makeItem(id)
      truthItems.push(item)
      applyMessage(tracker.after({ type: "session.event", tabId: "fuzz", event: { kind: "item", item } }))
    } else if (op < 7) {
      const idx = rand(truthItems.length)
      const prev = truthItems[idx]!
      const updated = makeItem(prev.id, prev.type === "tool" ? 3 : prev.type === "permission" ? 9 : rand(12))
      truthItems[idx] = updated
      applyMessage(tracker.after({ type: "session.event", tabId: "fuzz", event: { kind: "item", item: updated } }))
    } else if (op === 7) {
      const idx = rand(truthItems.length)
      const dropId = truthItems[idx]!.id
      truthItems = truthItems.filter((i) => i.id !== dropId)
      applyMessage(tracker.after({ type: "session.event", tabId: "fuzz", event: { kind: "items.remove", ids: [dropId] } }))
    } else {
      truthBusy = !truthBusy
      applyMessage(tracker.after({ type: "session.event", tabId: "fuzz", event: { kind: "status", busy: truthBusy } }))
    }
    expect(clientRows).toEqual(threadRows(truthItems, truthBusy))
  }
})

test("a status of an idle thread that can be stopped changes no row", () => {
  const rows = new ThreadRows()
  rows.after({ type: "session.history", tabId: "t", items: [user("u1"), text("hi")] })
  for (const canStop of [true, false]) expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "status", busy: false, canStop } })).toBeUndefined()
  expect(rows.after({ type: "session.event", tabId: "t", event: { kind: "status", busy: true, canStop: true } })).toMatchObject({ rows: [{ type: "working" }, { type: "item", id: "hi" }] })
})
