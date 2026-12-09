import { beforeEach, expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../test-support"
import { loadWindowState, paneWidths, saveWindowState, windowStatePath } from "./state"

beforeEach(() => (process.env.COMET_HOME = tempFolder("home")))

test("an empty window when nothing is saved", () => {
  expect(loadWindowState(windowStatePath())).toEqual({ tabs: [], threads: {}, recent: [], keyed: {}, layouts: {}, closed: [], moved: {}, forks: {}, handoffs: {}, widths: {} })
})

test("saves and loads the window's tabs across projects, with each tab's thread", () => {
  const comet = { id: "t1", title: "Fix tabs", project: "/work/comet", terminals: [{ id: "x1", title: "Terminal" }], panelActive: "x1", agent: "codex" as const, model: "opus", effort: "high" as const, fast: true, permissionMode: "acceptEdits" as const }
  const chatwoot = { id: "t2", title: "Inbox", project: "/work/chatwoot", terminals: [], agent: "claude" as const, model: "default", permissionMode: "default" as const }
  const state = { tabs: [comet, chatwoot], active: "t2", threads: { t1: { sessionId: "s1", threadStart: "abc", turnFrom: "def", turnTo: "123" } }, recent: ["/work/chatwoot", "/work/comet"], keyed: { "/work/comet\nconv-1": { key: "conv-1", sessionId: "s1" } }, layouts: { t2: { sidebar: "support.inbox", panels: [{ panel: "support.conversation", params: { id: 1 } }], hiddenCards: [] } }, closed: [], moved: { "codex\nth1": "/work/comet-side" }, forks: { "codex\nth2": "codex\nth1" }, handoffs: { "claude\nth3": { from: "codex\nth2", fromModel: "gpt-5", toModel: "opus" } }, widths: { sidebar: 280, session: 640 } }
  saveWindowState(windowStatePath(), state)
  expect(loadWindowState(windowStatePath())).toEqual(state)
})

test("drops the bare snapshots a thread saved before checkpoints were commits, and keeps the rest of it", () => {
  const old = { t1: { sessionId: "s1", baseline: "abc", turnBaseline: "def", turnHead: "123" }, t2: { sessionId: "s2", threadStart: { tree: "abc", at: 1 }, turnStart: { tree: "def", at: 1 } } }
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [], threads: old, recent: [], keyed: {} }))
  expect(loadWindowState(windowStatePath()).threads).toEqual({ t1: { sessionId: "s1" }, t2: { sessionId: "s2" } })
})

test("holds the messages that waited when Comet quit, in a tab, under a plugin's key and in a closed tab", () => {
  const tab = { id: "t1", title: "Fix tabs", project: "/work/comet", terminals: [], agent: "codex" as const, model: "opus", permissionMode: "default" as const }
  const waits = { sessionId: "s1", queue: [{ id: "m1", text: "Then this" }], queueHeld: false }
  const none = { sessionId: "s2", queue: [], queueHeld: false }
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [tab], threads: { t1: waits, t2: none }, recent: [], keyed: { one: waits, two: none }, closed: [{ tab, index: 0, thread: waits }, { tab, index: 0 }] }))
  const held = { ...waits, queueHeld: true }
  const loaded = loadWindowState(windowStatePath())
  // Bun 1.4.4's toMatchObject skips an expected object it has already seen, and `held` is expected three times.
  expect([loaded.threads, loaded.keyed, loaded.closed]).toEqual([{ t1: held, t2: none }, { one: held, two: none }, [{ tab, index: 0, thread: held }, { tab, index: 0 }]])
})

test("drops a saved tab that is not whole", () => {
  const whole = { id: "t1", title: "Fix tabs", project: "/work/comet", terminals: [], agent: "codex" as const, model: "opus", permissionMode: "default" as const }
  // Each tab lacks one field, so a check that skips any field keeps one.
  const partial = Object.keys(whole).filter((field) => field !== "agent").map((field) => Object.fromEntries(Object.entries(whole).filter(([key]) => key !== field)))
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [null, ...partial, whole], threads: {}, recent: [], keyed: {} }))
  expect(loadWindowState(windowStatePath()).tabs).toEqual([whole])
})

test("a tab saved before Comet ran more than one agent runs Claude Code, open or closed", () => {
  const { agent: _, ...old } = { id: "t1", title: "Fix tabs", project: "/work/comet", terminals: [], agent: "codex" as const, model: "opus", permissionMode: "default" as const }
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [old], threads: {}, recent: [], keyed: {}, closed: [{ tab: old, index: 0 }] }))
  const loaded = loadWindowState(windowStatePath())
  expect(loaded.tabs).toEqual([{ ...old, agent: "claude" as const }])
  expect(loaded.closed).toEqual([{ tab: { ...old, agent: "claude" as const }, index: 0 }])
})

test("reads each part of a broken window that has the wrong shape as empty, and keeps what is whole", () => {
  const tab = { id: "t1", title: "Fix tabs", project: "/work/comet", terminals: [], agent: "codex" as const, model: "opus", permissionMode: "default" as const }
  const empty = { tabs: [], threads: {}, recent: [], keyed: {}, layouts: {}, closed: [], moved: {}, forks: {}, handoffs: {}, widths: {} }
  const broken = { tabs: "t1", active: 1, threads: "t1", recent: [1, "/work/comet"], keyed: "k", layouts: "l", closed: [null, { tab, index: 1.5 }, { tab, index: 2 }], moved: "m" }
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify(broken))
  expect(loadWindowState(windowStatePath())).toEqual({ ...empty, recent: ["/work/comet"], closed: [{ tab, index: 2 }] })
  // JSON's null is an object too.
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ threads: null, keyed: null, layouts: null, moved: null, keys: "s1" }))
  expect(loadWindowState(windowStatePath())).toEqual(empty)
})

test("keeps only the pane widths that are a positive number of points", () => {
  expect(paneWidths({ sidebar: 280, session: "wide", extra: 1 })).toEqual({ sidebar: 280 })
  expect(paneWidths({ sidebar: -10, session: Number.NaN })).toEqual({})
  expect(paneWidths(null)).toEqual({})
  // A width too large for a number, such as 1e999, reads as Infinity.
  expect(paneWidths({ sidebar: Number.POSITIVE_INFINITY })).toEqual({})
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [], threads: {}, recent: [], keyed: {}, widths: { session: 0 } }))
  expect(loadWindowState(windowStatePath()).widths).toEqual({})
})

test("a dev Comet keeps its window apart from the installed Comet's", () => {
  const home = process.env.COMET_HOME!
  saveWindowState(windowStatePath(), { tabs: [], threads: {}, recent: ["/work/installed"], keyed: {}, layouts: {}, closed: [], moved: {}, forks: {}, handoffs: {}, widths: {} })
  process.env.COMET_INSTANCE = "dev"
  try {
    saveWindowState(windowStatePath(), { tabs: [], threads: {}, recent: ["/work/dev"], keyed: {}, layouts: {}, closed: [], moved: {}, forks: {}, handoffs: {}, widths: {} })
    expect(existsSync(join(home, "dev", "window.json"))).toBe(true)
    expect(loadWindowState(windowStatePath()).recent).toEqual(["/work/dev"])
  } finally {
    delete process.env.COMET_INSTANCE
  }
  expect(loadWindowState(windowStatePath()).recent).toEqual(["/work/installed"])
})

test("reads a window saved when keys kept only their session, as threads that resume it", () => {
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [], threads: {}, recent: [], keys: { "/work/comet\nconv-1": "s1", "/work/comet\nconv-2": 2 } }))
  expect(loadWindowState(windowStatePath()).keyed).toEqual({ "/work/comet\nconv-1": { key: "conv-1", sessionId: "s1" } })
})

test("externalizes queued message images to blobs/ on save and hydrates them back on load", () => {
  const image = { mediaType: "image/png" as const, data: Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]).toString("base64") }
  const queued = { id: "q1", text: "Look", images: [image] }
  saveWindowState(windowStatePath(), {
    tabs: [],
    threads: { t1: { queue: [queued], queueHeld: true } },
    recent: [],
    keyed: {},
    layouts: {},
    closed: [],
    moved: {},
    forks: {},
    handoffs: {},
    widths: {},
  })
  const raw = readFileSync(windowStatePath(), "utf8")
  expect(raw).not.toContain(image.data)
  expect(raw).toContain("blobs")
  expect(loadWindowState(windowStatePath()).threads.t1).toEqual({ queue: [queued], queueHeld: true })
})
