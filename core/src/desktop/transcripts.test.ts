import { afterEach, beforeEach, expect, test } from "bun:test"
import type { ClientMessage, CoreMessage, TabInfo, ThreadItem } from "@comet/protocol"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { fakeAgent, tempFolder } from "../test-support"
import { Agents } from "../engine/registry"
import { LoopStore, loopDbPath } from "../engine/store"
import { Delegations } from "../delegate/delegations"
import { ToolSessions } from "../engine/mcp/sessions"
import { dispatch, type Send } from "../platform/handlers"
import { Terminals } from "../engine/terminal/terminals"
import { openDesktop, type Desktop } from "."
import { ThreadRows, threadRows } from "./thread-rows"
import { firstPageStart, itemBytes, PAGE_BYTES } from "./transcripts"

type History = Extract<CoreMessage, { type: "session.history" }>
type Older = Extract<CoreMessage, { type: "session.older" }>
const windows: Desktop[] = []
const stores: LoopStore[] = []
beforeEach(() => (process.env.COMET_HOME = tempFolder("home")))
afterEach(() => {
  for (const window of windows.splice(0)) window.stop()
  for (const store of stores.splice(0)) store.close()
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
  const claude = fakeAgent("claude", ["steer", "rewind", "fork"]), codex = fakeAgent("codex")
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
  expect(big.slice(start).reduce((sum, i) => sum + itemBytes(i), 0)).toBeLessThanOrEqual(PAGE_BYTES)
  expect(start).toBeGreaterThan(big.findIndex((i) => i.id === "u10"))
  const huge = [...turns(2), edit("huge", PAGE_BYTES * 2)]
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
  expect(first.items.reduce((sum, i) => sum + itemBytes(i), 0)).toBeLessThanOrEqual(PAGE_BYTES)
  expect(pages.length).toBeGreaterThan(3)
  for (const page of pages) expect(page.items.length === 1 || page.items.reduce((sum, i) => sum + itemBytes(i), 0) <= PAGE_BYTES * 1.01).toBe(true)
  expect(items.filter((i) => i.type === "changes").map((i) => i.id)).toEqual(["changes:u3", "changes:u55"])
  expect(items.findIndex((i) => i.id === "changes:u3")).toBe(items.findIndex((i) => i.id === "result:u3") + 1)
  expect(pages.at(-1)!.older).toBeUndefined()
  // The rows the phone's live patches count from cover the whole thread, not the page.
  mac.rows().prepare(full)
  const event: CoreMessage = { type: "session.event", tabId: "a", event: { kind: "item", item: user("u60") } }
  expect(phone.rows().after(event)).toEqual(mac.rows().after(event))
})

test("an item larger than a page travels alone, and an unknown cursor is an error", async () => {
  const project = tempFolder("huge")
  const { claude, client } = open({ tabs: [tab("a", project)], active: "a", threads: { a: { sessionId: "s1" } }, recent: [] })
  claude.history = [...turns(3), edit("huge", PAGE_BYTES + 1000), ...turns(12).map((i) => ({ ...i, id: `late-${i.id}` }))]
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

test("a handed-over thread comes whole, since it reads from more than one thread", async () => {
  const project = tempFolder("handed")
  const { codex, client } = open({ tabs: [tab("a", project, "codex")], active: "a", threads: { a: { sessionId: "x1", agent: "codex" } }, recent: [] })
  codex.history = turns(30)
  const mac = await client(false)
  await whole(mac, "a")
  await dispatch(windows[0]!.handlers, { type: "tabs.save", tabs: [{ ...tab("a", project), model: "opus" }], active: "a" }, () => {})
  const phone = await client()
  const { first, pages } = await paged(phone, "a")
  expect(pages).toEqual([])
  expect(first.items.at(-1)).toMatchObject({ type: "handoff" })
  expect(first.items).toEqual((await whole(await client(false), "a")).items)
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
