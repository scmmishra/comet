import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import type { ClientMessage, CoreMessage, TabInfo, ThreadItem } from "@comet/protocol"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fakeAgent, repoWithWorktree, tempFolder, until } from "../test-support"
import { Agents } from "../engine/registry"
import { LoopStore, loopDbPath } from "../engine/store"
import { Delegations } from "../delegate/delegations"
import { ToolSessions } from "../engine/mcp/sessions"
import { dispatch, type Send } from "../platform/handlers"
import { Terminals } from "../engine/terminal/terminals"
import { openDesktop, type Desktop } from "."
import { ThreadRows, threadRows } from "./thread-rows"
import type { Store } from "./store"
import { FIRST_PAGE_BYTES, firstPageStart, itemBytes, OLDER_PAGE_BYTES, Transcripts } from "./transcripts"

type History = Extract<CoreMessage, { type: "session.history" }>
type Older = Extract<CoreMessage, { type: "session.older" }>
const windows: Desktop[] = []
const stores: LoopStore[] = []
beforeEach(() => (process.env.COMET_HOME = tempFolder("home")))
afterEach(() => {
  for (const window of windows.splice(0)) window.stop()
  for (const store of stores.splice(0)) store.close()
  mock.restore()
})

const tab = (id: string, project: string, agent: TabInfo["agent"] = "claude"): TabInfo => ({ id, title: "New session", project, terminals: [], agent, model: "default", permissionMode: "default" })
const user = (id: string): ThreadItem => ({ type: "user", id, text: `Turn ${id}` })
const edit = (id: string, bytes: number): ThreadItem => ({ type: "tool", id, name: "Edit", summary: "a.ts", file: "a.ts", kind: "edit", label: "Edited a.ts", edits: [{ before: "x".repeat(bytes / 2), after: "y".repeat(bytes / 2) }], result: { output: "", isError: false } })
// A turn of the shape that makes threads large: a user message, a big edit, a reply and the result.
const turn = (n: number, editBytes = 1_000): ThreadItem[] => [
  user(`u${n}`), edit(`e${n}`, editBytes), { type: "text", id: `a${n}`, text: `Reply ${n}`, done: true }, { type: "result", id: `result:u${n}`, durationMs: 1000, isError: false },
]
const turns = (count: number, editBytes?: (n: number) => number) => Array.from({ length: count }, (_, n) => turn(n, editBytes?.(n))).flat()

function open(state: object) {
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify(state))
  const claude = fakeAgent("claude", ["steer", "rewind", "fork"], [], true), codex = fakeAgent("codex")
  const store = new LoopStore(loopDbPath()); stores.push(store)
  const agents = new Agents(() => {}, { coreVersion: "0.0.0", compactIdle: () => false }, { claude: claude.make, codex: codex.make, antigravity: fakeAgent("antigravity").make }, { store })
  const rows = new Map<Send, ThreadRows>()
  const window = openDesktop({
    broadcast: () => {}, terminals: new Terminals({ output: () => {}, exit: () => {} }), agents, loopStore: store,
    delegations: new Delegations(agents), tools: new ToolSessions(() => "http://127.0.0.1:0/mcp"),
    tabClosed: () => {}, worktreeGoing: () => {}, tabsChanged: () => {}, turnEnded: () => {}, threadShown: () => {}, stale: () => {},
    seedRows: (reply, tabId, items) => rows.get(reply)?.seedRows(tabId, items),
  })
  windows.push(window)
  const client = async (asks = true) => {
    const got: CoreMessage[] = [], reply: Send = (m) => got.push(m)
    rows.set(reply, new ThreadRows())
    await window.tabs.greet(reply, asks)
    await window.tabs.whenSettled(reply)
    const ask = async (message: ClientMessage) => { await dispatch(window.handlers, message, reply); await window.tabs.whenSettled(reply) }
    return { got, ask, rows: () => rows.get(reply)! }
  }
  return { window, claude, codex, client }
}

async function whole(client: Awaited<ReturnType<ReturnType<typeof open>["client"]>>, tabId: string): Promise<History> {
  await client.ask({ type: "thread.load", tabId })
  return client.got.findLast((m): m is History => m.type === "session.history" && m.tabId === tabId)!
}

// Loads the first page, then every older page, as the phone does.
async function paged(client: Awaited<ReturnType<ReturnType<typeof open>["client"]>>, tabId: string) {
  await client.ask({ type: "thread.load", tabId, turns: 10 })
  const first = client.got.findLast((m): m is History => m.type === "session.history" && m.tabId === tabId)!
  const pages: Older[] = []
  let items = [...first.items], older = first.older
  while (older) {
    await client.ask({ type: "thread.older", tabId, before: older })
    const page = client.got.at(-1) as Older
    expect(page).toMatchObject({ type: "session.older", tabId, before: older })
    pages.push(page)
    items = [...page.items, ...items]
    older = page.older
  }
  return { first, pages, items }
}

test("the first page starts at the last turns, keeps live items, never starts on a changes card, and stays in budget", () => {
  const items = turns(20)
  expect(items[firstPageStart(items, 10, new Set())]!.id).toBe("u10")
  expect(firstPageStart(turns(4), 10, new Set())).toBe(0)
  expect(items[firstPageStart(items, 10, new Set(["e3"]))]!.id).toBe("e3")
  const withCard: ThreadItem[] = [...turn(0), { type: "changes", id: "changes:u0", files: [] }, ...turn(1)]
  expect(withCard[firstPageStart(withCard, 10, new Set(), itemBytes(withCard.at(-1)!) * 4 + itemBytes(withCard[4]!))]!.type).not.toBe("changes")
  const big = turns(20, (n) => (n >= 15 ? 1_500_000 : 1_000))
  const start = firstPageStart(big, 10, new Set())
  expect(big.slice(start).reduce((sum, i) => sum + itemBytes(i), 0)).toBeLessThanOrEqual(FIRST_PAGE_BYTES)
  expect(start).toBeGreaterThan(big.findIndex((i) => i.id === "u10"))
  const huge = [...turns(2), edit("huge", FIRST_PAGE_BYTES * 2)]
  expect(firstPageStart(huge, 10, new Set())).toBe(huge.length - 1)
})

test("a long thread in pages gives the same items in the same order as the whole history, with every row on the first page", async () => {
  const project = tempFolder("long")
  const { claude, client } = open({ tabs: [tab("a", project)], active: "a", threads: { a: { sessionId: "s1", turnChanges: { u3: [{ path: "a.ts", status: "modified", additions: 1, deletions: 0 }], u55: [{ path: "b.ts", status: "added", additions: 2, deletions: 0 }] } } }, recent: [] })
  claude.history = turns(60, (n) => (n % 5 === 4 ? 1_800_000 : 200_000))
  const mac = await client(false), phone = await client()
  const full = await whole(mac, "a")
  expect(full.older).toBeUndefined()
  const { first, pages, items } = await paged(phone, "a")
  expect(items).toEqual([...full.items])
  expect(first.rows).toEqual(threadRows(full.items, false))
  // The last ten turns pass the budget, so the page starts later than u50.
  expect(first.items.findIndex((i) => i.id === "u54")).toBeGreaterThanOrEqual(-1)
  expect(full.items.findIndex((i) => i.id === first.items[0]!.id)).toBeGreaterThan(full.items.findIndex((i) => i.id === "u50"))
  expect(first.items.reduce((sum, i) => sum + itemBytes(i), 0)).toBeLessThanOrEqual(FIRST_PAGE_BYTES)
  expect(pages.length).toBeGreaterThan(3)
  for (const page of pages) expect(page.items.length === 1 || page.items.reduce((sum, i) => sum + itemBytes(i), 0) <= OLDER_PAGE_BYTES * 1.01).toBe(true)
  expect(items.filter((i) => i.type === "changes").map((i) => i.id)).toEqual(["changes:u3", "changes:u55"])
  expect(items.findIndex((i) => i.id === "changes:u3")).toBe(items.findIndex((i) => i.id === "result:u3") + 1)
  expect(pages.at(-1)!.older).toBeUndefined()
  // The rows the phone's live patches count from cover the whole thread, not the page.
  mac.rows().prepare(full)
  const event: CoreMessage = { type: "session.event", tabId: "a", event: { kind: "item", item: user("u60") } }
  expect(phone.rows().after(event)).toEqual(mac.rows().after(event))
})

test("an older page is small, so it holds up little on a slow link, while the first page keeps its own budget", async () => {
  const project = tempFolder("small")
  const { claude, client } = open({ tabs: [tab("a", project)], active: "a", threads: { a: { sessionId: "s1" } }, recent: [] })
  claude.history = turns(40, () => 60_000)
  const { first, pages } = await paged(await client(), "a")
  const sizes = pages.map((page) => page.items.reduce((sum, i) => sum + itemBytes(i), 0))
  expect(first.items[0]!.id).toBe("u30")
  expect(first.items.reduce((sum, i) => sum + itemBytes(i), 0)).toBeGreaterThan(OLDER_PAGE_BYTES)
  expect(Math.max(...sizes)).toBeLessThanOrEqual(OLDER_PAGE_BYTES)
  // Each page is as full as the next item allows, so the thread takes few round trips.
  expect(Math.min(...sizes.slice(0, -1))).toBeGreaterThan(OLDER_PAGE_BYTES - 61_000)
})

test("a phone whose connection drops between two pages goes on from its cursor on the next one", async () => {
  const project = tempFolder("dropped")
  const { claude, client } = open({ tabs: [tab("a", project)], active: "a", threads: { a: { sessionId: "s1" } }, recent: [] })
  claude.history = turns(40, () => 60_000)
  const { pages } = await paged(await client(), "a")
  const next = await client()
  await next.ask({ type: "thread.load", tabId: "a", turns: 10 })
  await next.ask({ type: "thread.older", tabId: "a", before: pages[2]!.before })
  expect(next.got.at(-1)).toEqual(pages[2]!)
})

test("an item larger than a page travels alone, and an unknown cursor is an error", async () => {
  const project = tempFolder("huge")
  const { claude, client } = open({ tabs: [tab("a", project)], active: "a", threads: { a: { sessionId: "s1" } }, recent: [] })
  claude.history = [...turns(3), edit("huge", OLDER_PAGE_BYTES + 1000), ...turns(12).map((i) => ({ ...i, id: `late-${i.id}` }))]
  const mac = await client(false), phone = await client()
  const full = await whole(mac, "a")
  const { items, pages } = await paged(phone, "a")
  expect(items).toEqual([...full.items])
  expect(pages.find((p) => p.items.some((i) => i.id === "huge"))!.items.map((i) => i.id)).toEqual(["huge"])
  expect(() => dispatch(windows[0]!.handlers, { type: "thread.older", tabId: "a", before: "nothing" }, () => {})).toThrow("Comet could not find that part of the thread")
})

test("a short thread comes whole on the first page", async () => {
  const project = tempFolder("short")
  const { claude, client } = open({ tabs: [tab("a", project)], active: "a", threads: { a: { sessionId: "s1" } }, recent: [] })
  claude.history = turns(4)
  const mac = await client(false), phone = await client()
  const { first, pages } = await paged(phone, "a")
  expect(pages).toEqual([])
  expect(first.older).toBeUndefined()
  expect(first.items).toEqual((await whole(mac, "a")).items)
})

test("a running turn reaches the first page whole, merged with its live items, and the older pages hold only finished turns", async () => {
  const project = tempFolder("running")
  const { window, claude, client } = open({ tabs: [tab("a", project)], active: "a", threads: { a: { sessionId: "claude-session" } }, recent: [] })
  claude.history = turns(30).map((i) => ({ ...i, id: `old-${i.id}` }))
  const mac = await client(false)
  await whole(mac, "a")
  await dispatch(window.handlers, { type: "session.send", tabId: "a", text: "Keep going" }, () => {})
  const session = claude.sessions[0]!
  for (let n = 0; n < 15; n++) session.emit({ kind: "item", item: { type: "text", id: `live-${n}`, text: `Step ${n}`, done: n < 14 } })
  session.emit({ kind: "text.delta", id: "live-14", delta: " more" })
  const phone = await client()
  const { first, items } = await paged(phone, "a")
  const live = first.items.slice(first.items.findIndex((i) => i.type === "user" && i.text === "Keep going"))
  expect(live.map((i) => i.id)).toEqual(["u1", ...Array.from({ length: 15 }, (_, n) => `live-${n}`)])
  expect(live.at(-1)).toMatchObject({ text: "Step 14 more" })
  const again = (await whole(await client(false), "a")).items
  expect(items.map((i) => i.id)).toEqual(again.map((i) => i.id))
  expect(items).toEqual([...again])
})

test("a thread whose only turn runs comes whole", async () => {
  const project = tempFolder("only")
  const { window, claude, client } = open({ tabs: [tab("a", project)], active: "a", threads: {}, recent: [] })
  await dispatch(window.handlers, { type: "session.send", tabId: "a", text: "Start" }, () => {})
  for (let n = 0; n < 30; n++) claude.sessions[0]!.emit({ kind: "item", item: { type: "text", id: `t${n}`, text: `Step ${n}`, done: true } })
  const { first, pages } = await paged(await client(), "a")
  expect(pages).toEqual([])
  expect(first.items.map((i) => i.id)).toEqual(["u1", ...Array.from({ length: 30 }, (_, n) => `t${n}`)])
})

test("a rewound thread pages up to its rewind, as its whole history does", async () => {
  const project = tempFolder("rewound")
  const { claude, client } = open({ tabs: [tab("a", project)], active: "a", threads: { a: { sessionId: "s1", rewind: { at: "a39", from: "u40" } } }, recent: [] })
  claude.history = turns(50)
  const full = await whole(await client(false), "a")
  expect(full.items.at(-1)!.id).toBe("result:u39")
  const { items, first } = await paged(await client(), "a")
  expect(first.items[0]!.id).toBe("u30")
  expect(items).toEqual([...full.items])
})

test("a forked thread pages through the items it copied, as its whole history does", async () => {
  const project = tempFolder("forked")
  const { claude, client } = open({ tabs: [tab("a", project), tab("b", project)], active: "a", threads: { a: { sessionId: "s1" } }, recent: [] })
  claude.history = turns(50)
  const mac = await client(false)
  await whole(mac, "a")
  await mac.ask({ type: "thread.fork", tabId: "a", messageId: "u40" })
  const forked = mac.got.findLast((m) => m.type === "thread.forked")
  if (forked?.type !== "thread.forked") throw new Error("expected thread.forked")
  await mac.ask({ type: "thread.resume", tabId: "b", agent: "claude", threadId: forked.threadId })
  const full = await whole(await client(false), "b")
  expect(full.forkedFrom).toBeDefined()
  expect(full.items.at(-1)!.id).toBe("result:u40")
  const { items, first, pages } = await paged(await client(), "b")
  expect(first.forkedFrom).toBe(full.forkedFrom)
  expect(pages.length).toBeGreaterThan(0)
  expect(items).toEqual([...full.items])
})

test("a handed-over thread comes in pages across the handoff, before and after its next agent starts", async () => {
  const project = tempFolder("handed")
  const { window, codex, claude, client } = open({ tabs: [tab("a", project, "codex")], active: "a", threads: { a: { sessionId: "x1", agent: "codex" } }, recent: [] })
  codex.history = turns(30)
  await whole(await client(false), "a")
  const same = async () => {
    const full = await whole(await client(false), "a"), { first, pages, items } = await paged(await client(), "a")
    expect(full.older).toBeUndefined()
    expect(pages.length).toBeGreaterThan(0)
    expect(first.rows).toEqual(threadRows(full.items, false))
    expect(items).toEqual([...full.items])
    return first
  }
  await dispatch(window.handlers, { type: "tabs.save", tabs: [{ ...tab("a", project), model: "opus" }], active: "a" }, () => {})
  const waiting = await same()
  expect(waiting.items.at(-1)).toMatchObject({ type: "handoff", from: { agent: "codex" }, to: { agent: "claude", model: "opus" } })
  // The handoff counts as one of the ten turns, and the app finds the cursor among the items it holds.
  expect([waiting.items[0]!.id, waiting.older]).toEqual(["u21", "u21"])
  await sendText(window, "Go on")
  claude.sessions[0]!.finish()
  expect((await same()).items.slice(-3).map((i) => i.type)).toEqual(["handoff", "user", "result"])
})

test("each pick of an agent or a model sends a client only what it holds", async () => {
  const project = tempFolder("handed"), onCodex = { ...tab("a", project, "codex"), title: "Fix it" }
  const { window, codex, client } = open({ tabs: [onCodex, tab("b", project)], active: "a", threads: { a: { sessionId: "x1", agent: "codex" } }, recent: [] })
  codex.history = turns(30)
  const mac = await client(false), phone = await client(), idle = await client()
  await paged(phone, "a")
  const pick = async (...picks: Partial<TabInfo>[]) => {
    const before = [mac, phone].map(({ got }) => histories(got).length)
    await Promise.all(picks.map((change) => dispatch(window.handlers, { type: "tabs.save", tabs: [{ ...onCodex, ...change }, tab("b", project)], active: "a" }, () => {})))
    await until(() => [mac, phone].every(({ got }, n) => histories(got).length > before[n]!))
    await Bun.sleep(5)
    const full = histories(mac.got).at(-1)!, page = histories(phone.got).at(-1)!
    expect(histories(phone.got)).toHaveLength(before[1]! + 1)
    expect(page.items).toEqual(full.items.slice(-page.items.length))
    expect(page.rows).toEqual(threadRows(full.items, false))
    expect(full.older).toBeUndefined()
    return { full, page }
  }
  const { full, page } = await pick({ agent: "claude", model: "opus" })
  expect(full.items).toHaveLength(turns(30).length + 1)
  expect(page.items.at(-1)).toMatchObject({ type: "handoff", from: { agent: "codex" }, to: { agent: "claude", model: "opus" } })
  // The handoff counts as one of the ten turns. The app finds the cursor among the items it holds, so it keeps the older ones.
  expect([page.items[0]!.id, page.older]).toEqual(["u21", "u21"])
  expect((await pick({ agent: "claude", model: "sonnet" })).page.items.at(-1)).toMatchObject({ to: { agent: "claude", model: "sonnet" } })
  expect((await pick({ agent: "antigravity" }, { agent: "claude", model: "opus" })).page.items.at(-1)).toMatchObject({ to: { agent: "claude", model: "opus" } })
  expect((await pick({}, { agent: "claude" }, {})).page.items.map((i) => i.id)).toEqual(turns(30).slice(-40).map((i) => i.id))
  await pick({ agent: "claude" })
  expect(histories(idle.got)).toEqual([])
})

test("a second pick, made while the first one waits for an agent's history, still reaches a phone that shows the thread", async () => {
  const project = tempFolder("slow"), onCodex = tab("a", project, "codex")
  const { window, codex, client } = open({ tabs: [onCodex], active: "a", threads: { a: { sessionId: "x1", agent: "codex" } }, recent: [] })
  // Comet keeps no copy of an empty history, so it asks the agent each time.
  codex.history = []
  const phone = await client(), pick = (change: Partial<TabInfo>) => dispatch(window.handlers, { type: "tabs.save", tabs: [{ ...onCodex, ...change }], active: "a" }, () => {})
  await phone.ask({ type: "thread.load", tabId: "a", turns: 10 })
  const read = Promise.withResolvers<void>()
  codex.holdHistory = read.promise
  await pick({ agent: "claude" })
  await Bun.sleep(5)
  await pick({})
  await pick({ agent: "claude", model: "opus" })
  await Bun.sleep(5)
  read.resolve()
  await until(() => histories(phone.got).at(-1)!.items.length > 0)
  expect(histories(phone.got).at(-1)!.items).toMatchObject([{ type: "handoff", to: { agent: "claude", model: "opus" } }])
})

test("a client that asks for each history gets none for the front tab, on connect or when the front tab changes", async () => {
  const project = tempFolder("asks")
  const { window, claude, client } = open({ tabs: [tab("a", project), tab("b", project)], active: "a", threads: { a: { sessionId: "s1" }, b: { sessionId: "s2" } }, recent: [] })
  claude.history = turns(3)
  const phone = await client(), mac = await client(false)
  expect(mac.got.some((m) => m.type === "session.history")).toBe(true)
  await dispatch(window.handlers, { type: "tabs.save", tabs: [tab("a", project), tab("b", project)], active: "b" }, () => {})
  await window.tabs.whenSettled(() => {})
  await Bun.sleep(10)
  expect(phone.got.some((m) => m.type === "session.history")).toBe(false)
})

const outside = (n: number): ThreadItem[] => [
  { type: "user", id: `n${n}`, text: `Outside ${n}` }, { type: "text", id: `n${n}:0`, text: `Outside reply ${n}`, done: true }, { type: "result", id: `result:n${n}`, durationMs: 1, isError: false },
]
const dated = (items: readonly ThreadItem[], at = Date.now()) => items.map((i) => (i.type === "user" || i.type === "text" ? { ...i, at } : i))
type Fake = ReturnType<typeof open>["claude"]
let stamps = 0
// The agent's record changes a moment after whatever Comet did last, and before Comet looks again.
async function writes(agent: Fake, ...items: ThreadItem[]) {
  await Bun.sleep(4)
  agent.history = [...(agent.history ?? []), ...items]
  agent.changed = { stamp: `${++stamps}`, at: Date.now() - 1 }
  await Bun.sleep(2)
}
const histories = (got: readonly CoreMessage[], tabId = "a") => got.filter((m): m is History => m.type === "session.history" && m.tabId === tabId)
const lastIds = (got: readonly CoreMessage[], n: number) => histories(got).at(-1)!.items.slice(-n).map((i) => i.id)
const mirrored = (window: Desktop, tabId = "a") => window.loopStore.getItemsById(window.store.threadIdOf(tabId)!).map((i) => i.id)
const sendText = (window: Desktop, text: string, tabId = "a") => dispatch(window.handlers, { type: "session.send", tabId, text }, () => {})

test("an opened thread shows what Comet has at once, then the turns its agent's own CLI added, to each client as it asked for the thread", async () => {
  const { claude, client } = open({ tabs: [tab("a", tempFolder("outside"))], active: "a", threads: { a: { sessionId: "s1" } }, recent: [] })
  await writes(claude, ...turns(20))
  const mac = await client(false), phone = await client()
  await phone.ask({ type: "thread.load", tabId: "a", turns: 10 })
  expect(claude.historyReads).toBe(1)

  await writes(claude, ...outside(1))
  const read = Promise.withResolvers<void>()
  claude.holdHistory = read.promise
  const late = await client()
  await late.ask({ type: "thread.load", tabId: "a", turns: 2 })
  expect(lastIds(late.got, 1)).toEqual(["result:u19"])
  read.resolve()
  await until(() => [mac, phone, late].every(({ got }) => lastIds(got, 1)[0] === "result:n1"))
  expect([mac, phone, late].map(({ got }) => histories(got).length)).toEqual([2, 2, 2])
  expect(histories(mac.got)[1]!.items).toHaveLength(turns(20).length + 3)
  expect([phone, late].map(({ got }) => histories(got)[1]!.items[0]!.id)).toEqual(["u11", "u19"])
  expect(histories(phone.got)[1]!.older).toBe("u11")

  await (await client()).ask({ type: "thread.load", tabId: "a", turns: 2 })
  await Bun.sleep(10)
  expect(claude.historyReads).toBe(2)
  expect(histories(phone.got)).toHaveLength(2)
})

test("a tab that comes to the front looks for the turns its agent's own CLI added", async () => {
  const project = tempFolder("front"), tabs = [tab("a", project), tab("b", project, "codex")]
  const { window, claude, client } = open({ tabs, active: "a", threads: { a: { sessionId: "s1" } }, recent: [] })
  await writes(claude, ...turns(1))
  const mac = await client(false), front = (active: string) => dispatch(window.handlers, { type: "tabs.save", tabs, active }, () => {})
  await front("b")
  await writes(claude, ...outside(1))
  await front("a")
  await until(() => lastIds(mac.got, 1)[0] === "result:n1")
})

test("a message sent after a turn outside Comet goes to a session read from disk, and shows below that turn", async () => {
  const { window, claude, client } = open({ tabs: [tab("a", tempFolder("outside"))], active: "a", threads: {}, recent: [] })
  const mac = await client(false)
  await sendText(window, "one")
  claude.changed = { stamp: `${++stamps}`, at: Date.now() - 1 }
  claude.sessions[0]!.finish()
  await writes(claude, user("u1"), { type: "text", id: "native", text: "One.", done: true }, { type: "result", id: "result:u1", durationMs: 1, isError: false }, ...outside(1))
  await sendText(window, "two")
  expect(claude.calls).toEqual(["send one", "close", "send two"])
  expect(claude.sessions[1]!.options.resume).toBe("claude-session")
  expect(mirrored(window)).toEqual(["u1", "r1", "n1", "n1:0", "result:n1", "u3"])
  expect(histories(mac.got).at(-1)!.items.map((i) => i.id).slice(0, 5)).toEqual(["u1", "r1", "n1", "n1:0", "result:n1"])

  // Comet's own turn is no change from outside, so the session goes on.
  claude.changed = { stamp: `${++stamps}`, at: Date.now() - 1 }
  claude.sessions[1]!.finish()
  await Bun.sleep(5)
  await sendText(window, "three")
  expect(claude.calls.slice(2)).toEqual(["send two", "send three"])
  expect(claude.historyReads).toBe(1)
})

test("a turn that still ran outside Comet when it was read fills in, and a change that adds nothing sends nothing", async () => {
  const { window, claude, client } = open({ tabs: [tab("a", tempFolder("cut"))], active: "a", threads: { a: { sessionId: "s1" } }, recent: [] })
  const [asked, reply, result] = outside(1) as [ThreadItem, ThreadItem, ThreadItem]
  await writes(claude, ...turns(1), asked, result)
  const mac = await client(false), look = async () => { await (await client()).ask({ type: "thread.load", tabId: "a" }) }
  await writes(claude)
  await look()
  await until(() => claude.historyReads === 2)
  await Bun.sleep(5)
  expect(histories(mac.got)).toHaveLength(1)

  claude.history = [...turns(1), asked, reply, { type: "text", id: "n1:1", text: "And more.", done: true }, { ...result, durationMs: 9 } as ThreadItem, ...outside(2)]
  await writes(claude)
  await look()
  await until(() => histories(mac.got).length === 2)
  expect(histories(mac.got)[1]!.items).toEqual(claude.history)
  expect(mirrored(window)).toEqual(claude.history.map((i) => i.id))
})

test("a turn Comet ran by itself is not taken for one from outside, and a compacted history adds only what came later", async () => {
  const { window, claude, client } = open({ tabs: [tab("a", tempFolder("self"))], active: "a", threads: {}, recent: [] })
  await client(false)
  await sendText(window, "one")
  const { emit, finish } = claude.sessions[0]!, asked = { ...user("u1"), at: 1_000 } as ThreadItem
  emit({ kind: "item", item: asked }); finish()
  emit({ kind: "item", item: { type: "user", id: "self-started:x", text: "A command ended.", selfStarted: true, at: 2_000 } })
  emit({ kind: "item", item: { type: "text", id: "streamed", text: "Noted.", done: true, at: 3_000 } })
  const own = mirrored(window)
  const later = (n: number) => outside(n).map((i) => (i.type === "user" || i.type === "text" ? { ...i, at: 4_000 + n } : i))
  const woke: ThreadItem[] = [{ type: "user", id: "native-wake", text: "A command ended.", selfStarted: true, at: 1_990 }, { type: "text", id: "native-wake:0", text: "Noted.", done: true, at: 2_990 }]
  await writes(claude, asked, ...woke, ...later(1))
  await (await client()).ask({ type: "thread.load", tabId: "a" })
  await until(() => mirrored(window).includes("n1"))
  expect(mirrored(window)).toEqual([...own, "n1", "n1:0", "result:n1"])

  // The refilled turn is known by its id. A history cut by a compaction knows none.
  claude.history = [{ type: "compaction", id: "compaction:1", status: "done" }, { ...woke[0]!, id: "again" }]
  await writes(claude, ...later(2))
  await (await client()).ask({ type: "thread.load", tabId: "a" })
  await until(() => mirrored(window).includes("n2"))
  expect(mirrored(window)).toEqual([...own, ...[1, 2].flatMap((n) => outside(n).map((i) => i.id))])
})

const subagent = { id: "s", description: "Look", status: "running", background: true, startedAt: 1, toolUses: 0, items: [] } as const
const holds: Record<string, (made: ReturnType<typeof open> & { readonly side: string }) => unknown> = {
  "a turn": ({ claude }) => claude.sessions[0]!.begin("goes on"),
  "a subagent": ({ claude }) => claude.sessions[0]!.emit({ kind: "subagent", subagent }),
  "a background command": ({ claude }) => claude.sessions[0]!.emit({ kind: "background", tasks: [{ id: "b1", label: "bun dev", startedAt: 1 }] }),
  "a move to a worktree": ({ claude, side }) => claude.sessions[0]!.options.onMoved!(side),
  "a rewind its agent has not taken in": ({ window }) => window.store.updateThread("a", { rewind: { at: "x", from: "u9" } }),
  "a mirror its next session starts from": ({ window }) => window.loopStore.updateThreadById(window.store.threadIdOf("a")!, { replayReason: "rewind" }),
  "a rewind that runs": ({ window }) => void window.sessions.pause("a", () => new Promise(() => {})),
}

test.each(Object.keys(holds))("leaves a thread alone that has %s", async (name) => {
  const { repo, worktree } = repoWithWorktree(), made = open({ tabs: [tab("a", repo.dir)], active: "a", threads: {}, recent: [] }), { window, claude, client } = made
  await sendText(window, "one")
  claude.sessions[0]!.finish()
  // A turn's end carries out a move once Git has recorded the turn. One asked for after that waits for the next turn.
  await window.turns.whenSettled()
  await holds[name]!({ ...made, side: worktree })
  await writes(claude, user("u1"), ...outside(1))
  const calls = [...claude.calls]
  await client(false)
  await Bun.sleep(10)
  expect(claude.historyReads).toBe(0)
  expect(claude.calls).toEqual(calls)
  expect(mirrored(window)).not.toContain("n1")
  expect(window.sessions.movingTo("a") !== undefined).toBe(name === "a move to a worktree")
})

test("leaves a thread alone while a task it handed off still has work", async () => {
  const start = Delegations.prototype.open
  let idle = false
  spyOn(Delegations.prototype, "open").mockImplementation(function (this: Delegations, host) { return { ...start.call(this, host), idle: () => idle } })
  const { window, claude, client } = open({ tabs: [tab("a", tempFolder("task"))], active: "a", threads: {}, recent: [] })
  await sendText(window, "one")
  claude.sessions[0]!.finish()
  await writes(claude, user("u1"), ...outside(1))
  await client(false)
  await Bun.sleep(10)
  expect(claude.historyReads).toBe(0)
  idle = true
  await client(false)
  await until(() => mirrored(window).includes("n1"))
  expect(claude.calls.at(-1)).toBe("close")
})

test("adds nothing if a turn started while the agent's history was read", async () => {
  const { window, claude, client } = open({ tabs: [tab("a", tempFolder("race"))], active: "a", threads: {}, recent: [] })
  await sendText(window, "one")
  claude.sessions[0]!.finish()
  await writes(claude, user("u1"), ...outside(1))
  const read = Promise.withResolvers<void>()
  claude.holdHistory = read.promise
  const mac = await client(false)
  await until(() => claude.historyReads === 1)
  claude.sessions[0]!.begin("woke")
  claude.sessions[0]!.finish()
  read.resolve()
  await Bun.sleep(10)
  expect(mirrored(window)).toEqual(["u1", "r1", "u2", "r2"])
  expect(claude.calls).not.toContain("close")
  expect(histories(mac.got)).toHaveLength(1)
})

test("a message sent while an opened thread is checked waits for the check, and takes its turns along", async () => {
  const { window, claude, client } = open({ tabs: [tab("a", tempFolder("quick"))], active: "a", threads: { a: { sessionId: "s1", threadStart: "abc" } }, recent: [] })
  await writes(claude, ...turns(1))
  const mac = await client(false)
  await writes(claude, ...outside(1))
  const read = Promise.withResolvers<void>()
  claude.holdHistory = read.promise
  await client(false)
  await until(() => claude.historyReads === 2)
  const sending = sendText(window, "two")
  await Bun.sleep(5)
  expect(claude.calls).toEqual([])
  read.resolve()
  await sending
  expect(claude.historyReads).toBe(2)
  expect(mirrored(window).slice(-4)).toEqual(["n1", "n1:0", "result:n1", "u1"])
  expect(histories(mac.got)).toHaveLength(2)
})

test("a thread handed to another agent, and a fork, take the turns from outside along", async () => {
  const project = tempFolder("source"), codexTab = tab("a", project, "codex")
  const { window, claude, codex, client } = open({ tabs: [codexTab, tab("b", project)], active: "a", threads: { a: { sessionId: "x1", agent: "codex" }, b: { sessionId: "s1" } }, recent: [] })
  await Promise.all([writes(codex, ...turns(1)), writes(claude, ...turns(1))])
  const mac = await client(false)
  await mac.ask({ type: "thread.load", tabId: "b" })
  await Promise.all([writes(codex, ...outside(1)), writes(claude, ...outside(2))])

  await dispatch(window.handlers, { type: "tabs.save", tabs: [tab("a", project), tab("b", project)], active: "a" }, () => {})
  await sendText(window, "Go on")
  expect(claude.calls[0]).toContain("Outside reply 1")
  expect(histories(mac.got).at(-1)!.items.map((i) => i.id)).toContain("n1")

  await mac.ask({ type: "thread.fork", tabId: "b" })
  const forked = mac.got.findLast((m) => m.type === "thread.forked")
  const row = window.loopStore.findByNative("claude", forked?.type === "thread.forked" ? forked.threadId : "")!
  expect(window.loopStore.getItemsById(row.id).map((i) => i.id).slice(-3)).toEqual(["n2", "n2:0", "result:n2"])
})

test("a subagent that goes on in a new tab takes the turns from outside along", async () => {
  const project = tempFolder("subagent"), { window, claude, client } = open({ tabs: [tab("a", project)], active: "a", threads: { a: { sessionId: "s1" } }, recent: [] })
  const ls = window.loopStore, parent = window.store.threadIdOf("a")!, task = ls.createThread({ project, agent: "claude", nativeSessionId: "k1", title: "Look", parentThreadId: parent, task: { model: "default", run: 1, startedAt: 1 } })
  ls.importItemsById(task, turns(1))
  await writes(claude, ...turns(1), ...outside(1))
  const mac = await client(false), reads = claude.historyReads
  await mac.ask({ type: "thread.fork", tabId: "a", subagentId: task })
  expect(claude.historyReads).toBe(reads + 1)
  expect(ls.getItemsById(ls.findByNative("claude", "k1-fork")!.id).map((i) => i.id)).toEqual([...turns(1), ...outside(1)].map((i) => i.id))
})

test("a Mac that has not brought a tab to the front gets its new turns only then", async () => {
  const project = tempFolder("pending"), tabs = [tab("a", project, "codex"), tab("b", project)]
  const { window, claude, client } = open({ tabs, active: "a", threads: { b: { sessionId: "s1" } }, recent: [] })
  await writes(claude, ...turns(1))
  const mac = await client(false), phone = await client()
  await phone.ask({ type: "thread.load", tabId: "b", turns: 10 })
  await writes(claude, ...outside(1))
  await (await client()).ask({ type: "thread.load", tabId: "b", turns: 10 })
  await until(() => histories(phone.got, "b").length === 2)
  await Bun.sleep(5)
  expect(histories(mac.got, "b")).toEqual([])
  await dispatch(window.handlers, { type: "tabs.save", tabs, active: "b" }, () => {})
  await until(() => histories(mac.got, "b").length === 1)
  expect(histories(mac.got, "b")[0]!.items.at(-1)!.id).toBe("result:n1")
})

test("after a restart, Comet reads a thread's history again only if its agent wrote to it since", async () => {
  const first = open({ tabs: [tab("a", tempFolder("restart"))], active: "a", threads: { a: { sessionId: "s1" } }, recent: [] })
  // Comet notes a reply a moment after the agent wrote it.
  await writes(first.claude, ...dated(turns(1), Date.now() + 15))
  await first.client(false)
  const restart = (history: ThreadItem[], changed: Fake["changed"]) => {
    first.window.store.flush()
    const next = open(JSON.parse(readFileSync(join(process.env.COMET_HOME!, "window.json"), "utf8")))
    Object.assign(next.claude, { history, changed })
    return next
  }
  const same = restart(first.claude.history!, first.claude.changed)
  await same.client(false)
  await Bun.sleep(10)
  expect(same.claude.historyReads).toBe(0)

  await Bun.sleep(20)
  await writes(first.claude, ...dated(outside(1)))
  const changed = restart(first.claude.history!, first.claude.changed)
  // A new name is no sign that Comet has the turns.
  changed.window.loopStore.updateThreadById(changed.window.store.threadIdOf("a")!, { title: "Renamed" })
  const mac = await changed.client(false)
  await until(() => lastIds(mac.got, 1)[0] === "result:n1")
  expect(changed.claude.historyReads).toBe(1)
})

test("a check the agent cannot answer changes nothing, and a message still goes out", async () => {
  const { window, claude, client } = open({ tabs: [tab("a", tempFolder("fails"))], active: "a", threads: { a: { sessionId: "s1" } }, recent: [] })
  await writes(claude, ...turns(1))
  await client(false)
  await writes(claude, ...outside(1))
  claude.holdHistory = Promise.reject(new Error("No rollout found"))
  claude.holdHistory.catch(() => undefined)
  await sendText(window, "two")
  expect(claude.calls).toEqual(["send two"])
  expect(mirrored(window)).toEqual([...turns(1).map((i) => i.id), "u1"])
})

function checked() {
  const ls = new LoopStore(":memory:"), id = ls.createThread({ project: "/p", agent: "codex", nativeSessionId: "s" })
  stores.push(ls)
  const agent = { stamp: 1, native: dated(turns(1), 1_000), reads: 0, limits: [] as unknown[], reading: (): unknown => undefined }
  const threads = {
    changedAt: async () => ({ stamp: `${agent.stamp}`, at: agent.stamp * 1_000 }),
    history: async (_dir: string, _id: string, withinMs?: number) => { agent.reads++; agent.limits.push(withinMs); await agent.reading(); return structuredClone(agent.native) },
  }
  const transcripts = new Transcripts({ loopStore: ls } as unknown as Store, { get: () => ({ threads }) } as never, {} as never, () => {})
  const rest = { now: true }
  return { ls, id, agent, rest, transcripts, look: () => transcripts.catchUp(ls.getThreadById(id)!, () => rest.now), ids: () => ls.getItemsById(id).map((i) => i.id) }
}

const cutShort: Record<string, (made: ReturnType<typeof checked>) => void> = {
  "the agent does not answer": () => { throw new Error("Codex did not answer thread/read in 5 seconds.") },
  "a turn starts": ({ rest }) => (rest.now = false),
  "the thread is rewound": ({ ls, id }) => ls.removeItemsById(id, ["e0"]),
  "the thread leaves its session": ({ ls, id }) => ls.updateThreadById(id, { nativeSessionId: "other" }),
}

test.each(Object.keys(cutShort))("the end of a turn does not count a turn from outside as seen if a check missed it since %s", async (name) => {
  const made = checked(), { ls, id, agent, rest, transcripts, look, ids } = made
  expect(await transcripts.readThread(id, "codex", "/p", "s")).toHaveLength(4)
  Object.assign(agent, { stamp: 2, native: [...agent.native, ...dated(outside(1), 2_000)], reading: () => cutShort[name]!(made) })
  expect(await look()).toBe(false)
  expect(ids()).not.toContain("n1")
  Object.assign(agent, { reading: () => {} }); rest.now = true
  ls.updateThreadById(id, { nativeSessionId: "s" })

  await transcripts.sawOwnTurn(id)
  expect(await look()).toBe(true)
  expect(ids().slice(-3)).toEqual(["n1", "n1:0", "result:n1"])

  // That check vouches for the thread again, so Comet's own turn costs no read of the history.
  const { reads } = agent
  agent.stamp = 3
  await transcripts.sawOwnTurn(id)
  expect(await look()).toBe(false)
  expect(agent.reads).toBe(reads)
})

test("a new name for the thread does not cut a check short", async () => {
  const { ls, id, agent, transcripts, look, ids } = checked()
  await transcripts.readThread(id, "codex", "/p", "s")
  Object.assign(agent, { stamp: 2, native: [...agent.native, ...dated(outside(1), 2_000)], reading: () => Bun.sleep(3).then(() => ls.updateThreadById(id, { title: "Renamed" })) })
  expect(await look()).toBe(true)
  expect(ids().at(-1)).toBe("result:n1")
})

test("only a check, which a message may wait for, limits how long the agent may take to read its history", async () => {
  const { id, agent, transcripts, look } = checked()
  await transcripts.readThread(id, "codex", "/p", "s")
  agent.stamp = 2
  await look()
  expect(agent.limits).toEqual([undefined, 5_000])
})

const noAnswer = () => { const failed = Promise.reject<void>(new Error("Codex did not answer thread/read in 5 seconds.")); failed.catch(() => undefined); return failed }

// A thread whose first message waited for a check that ran out of time, and whose turn has ended since.
async function waitedOnce(hold: "holdHistory" | "holdChanged") {
  const made = open({ tabs: [tab("a", tempFolder("waited"))], active: "a", threads: { a: { sessionId: "s1" } }, recent: [] }), { window, claude, client } = made
  await writes(claude, ...turns(1))
  await client(false)
  await writes(claude, ...outside(1))
  claude[hold] = noAnswer()
  await sendText(window, "one")
  const ends = async () => { claude.changed = { stamp: `${++stamps}`, at: Date.now() - 1 }; claude.sessions.at(-1)!.finish(); await Bun.sleep(5) }
  return { ...made, ends }
}

test("a message waits once for a check that runs out of time, and again only after the agent's own CLI wrote more", async () => {
  const { window, claude, ends } = await waitedOnce("holdHistory")
  expect(claude.historyReads).toBe(2)
  // The first of these goes out as the turn ends, before Comet has noted how that turn left the agent's record.
  await dispatch(window.handlers, { type: "session.send", tabId: "a", text: "two", followUp: "queue" }, () => {})
  await ends()
  await until(() => claude.calls.includes("send two"))
  await ends()
  await sendText(window, "three")
  expect(claude.calls).toEqual(["send one", "send two", "send three"])
  expect(claude.historyReads).toBe(2)
  await ends()

  await writes(claude, ...outside(2))
  await sendText(window, "four")
  expect(claude.historyReads).toBe(3)
  await ends()
  await writes(claude, ...outside(3))
  claude.holdHistory = undefined
  await sendText(window, "five")
  expect(claude.historyReads).toBe(4)
  expect(mirrored(window).slice(-4)).toEqual(["n3", "n3:0", "result:n3", expect.any(String)])
})

test("a check that holds up nobody tries again for each visit, a message does not wait for it, and its turns still come in", async () => {
  const { window, claude, client, ends } = await waitedOnce("holdHistory")
  await ends()
  const late = Promise.withResolvers<void>()
  claude.holdHistory = late.promise
  const visit = async () => { await (await client()).ask({ type: "thread.load", tabId: "a" }); await Bun.sleep(5) }
  await visit(); await visit()
  expect(claude.historyReads).toBe(3)
  void sendText(window, "two")
  await until(() => claude.calls.includes("send two"))
  // The turn ends before the read does.
  await ends()
  late.resolve()
  await Bun.sleep(5)
  expect(mirrored(window)).not.toContain("n1")
  claude.holdHistory = noAnswer()
  await sendText(window, "three")
  expect(claude.historyReads).toBe(3)
  await ends()
  claude.holdHistory = undefined

  await visit()
  expect(claude.historyReads).toBe(4)
  await until(() => mirrored(window).includes("n1"))
  await visit()
  expect(claude.historyReads).toBe(4)
})

test("a message waits once for an agent that does not even say when its record changed", async () => {
  const { window, claude, client, ends } = await waitedOnce("holdChanged")
  await ends()
  const reads = claude.changedReads
  await (await client()).ask({ type: "thread.load", tabId: "a" })
  await Bun.sleep(5)
  await sendText(window, "two")
  expect(claude.calls).toEqual(["send one", "send two"])
  expect(claude.changedReads, "only the check as the thread showed").toBe(reads + 1)

  // The end of a turn asks again, and holds up nobody.
  claude.holdChanged = undefined
  await ends()
  await sendText(window, "three")
  expect([claude.changedReads, claude.historyReads]).toEqual([reads + 3, 1])
  await ends()
  await writes(claude, ...outside(2))
  await sendText(window, "four")
  expect(claude.historyReads).toBe(2)
  expect(mirrored(window)).toContain("n2")
})
