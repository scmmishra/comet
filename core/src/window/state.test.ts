import { beforeEach, expect, test } from "bun:test"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../test-support"
import { loadWindowState, paneWidths, saveWindowState, windowStatePath } from "./state"

beforeEach(() => (process.env.COMET_HOME = tempFolder("home")))

test("an empty window when nothing is saved", () => {
  expect(loadWindowState(windowStatePath())).toEqual({ tabs: [], threads: {}, recent: [], keyed: {}, layouts: {}, closed: [], moved: {}, widths: {} })
})

test("saves and loads the window's tabs across projects, with each tab's thread", () => {
  const comet = { id: "t1", title: "Fix tabs", project: "/work/comet", terminals: [{ id: "x1", title: "Terminal" }], panelActive: "x1", agent: "codex" as const, model: "opus", effort: "high" as const, fast: true, permissionMode: "acceptEdits" as const }
  const chatwoot = { id: "t2", title: "Inbox", project: "/work/chatwoot", terminals: [], agent: "claude" as const, model: "default", permissionMode: "default" as const }
  const state = { tabs: [comet, chatwoot], active: "t2", threads: { t1: { sessionId: "s1", threadStart: "abc", turnFrom: "def", turnTo: "123" } }, recent: ["/work/chatwoot", "/work/comet"], keyed: { "/work/comet\nconv-1": { key: "conv-1", sessionId: "s1" } }, layouts: { t2: { sidebar: "support.inbox", panels: [{ panel: "support.conversation", params: { id: 1 } }], hiddenCards: [] } }, closed: [], moved: {}, widths: { sidebar: 280, session: 640 } }
  saveWindowState(windowStatePath(), state)
  expect(loadWindowState(windowStatePath())).toEqual(state)
})

test("drops the bare snapshots a thread saved before checkpoints were commits, and keeps the rest of it", () => {
  const old = { t1: { sessionId: "s1", baseline: "abc", turnBaseline: "def", turnHead: "123" }, t2: { sessionId: "s2", threadStart: { tree: "abc", at: 1 }, turnStart: { tree: "def", at: 1 } } }
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [], threads: old, recent: [], keyed: {} }))
  expect(loadWindowState(windowStatePath()).threads).toEqual({ t1: { sessionId: "s1" }, t2: { sessionId: "s2" } })
})

test("holds the messages that waited when Comet quit, in a tab, under a plugin's key and in a closed tab", () => {
  const tab = { id: "t1", title: "Fix tabs", project: "/work/comet", terminals: [], agent: "codex", model: "opus", permissionMode: "default" }
  const waits = { sessionId: "s1", queue: [{ id: "m1", text: "Then this" }], queueHeld: false }
  const none = { sessionId: "s2", queue: [], queueHeld: false }
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [tab], threads: { t1: waits, t2: none }, recent: [], keyed: { one: waits, two: none }, closed: [{ tab, index: 0, thread: waits }, { tab, index: 0 }] }))
  const held = { ...waits, queueHeld: true }
  expect(loadWindowState(windowStatePath())).toMatchObject({ threads: { t1: held, t2: none }, keyed: { one: held, two: none }, closed: [{ tab, index: 0, thread: held }, { tab, index: 0 }] })
})

test("drops a saved tab that is not whole", () => {
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [{ id: "t1", title: "No project" }], threads: {}, recent: [], keyed: {} }))
  expect(loadWindowState(windowStatePath()).tabs).toEqual([])
})

test("keeps only the pane widths that are a positive number of points", () => {
  expect(paneWidths({ sidebar: 280, session: "wide", extra: 1 })).toEqual({ sidebar: 280 })
  expect(paneWidths({ sidebar: -10, session: Number.NaN })).toEqual({})
  expect(paneWidths(null)).toEqual({})
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [], threads: {}, recent: [], keyed: {}, widths: { session: 0 } }))
  expect(loadWindowState(windowStatePath()).widths).toEqual({})
})

test("a dev Comet keeps its window apart from the installed Comet's", () => {
  const home = process.env.COMET_HOME!
  saveWindowState(windowStatePath(), { tabs: [], threads: {}, recent: ["/work/installed"], keyed: {}, layouts: {}, closed: [], moved: {}, widths: {} })
  process.env.COMET_INSTANCE = "dev"
  try {
    saveWindowState(windowStatePath(), { tabs: [], threads: {}, recent: ["/work/dev"], keyed: {}, layouts: {}, closed: [], moved: {}, widths: {} })
    expect(existsSync(join(home, "dev", "window.json"))).toBe(true)
    expect(loadWindowState(windowStatePath()).recent).toEqual(["/work/dev"])
  } finally {
    delete process.env.COMET_INSTANCE
  }
  expect(loadWindowState(windowStatePath()).recent).toEqual(["/work/installed"])
})

test("reads a window saved when keys kept only their session, as threads that resume it", () => {
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [], threads: {}, recent: [], keys: { "/work/comet\nconv-1": "s1" } }))
  expect(loadWindowState(windowStatePath()).keyed).toEqual({ "/work/comet\nconv-1": { key: "conv-1", sessionId: "s1" } })
})
