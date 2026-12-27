import { beforeEach, expect, test } from "bun:test"
import { PERMISSION_MODES, type TabInfo } from "@comet/protocol"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../test-support"
import { emptyWindowState, loadWindowState, paneWidths, saveWindowState, windowStatePath } from "./state"

beforeEach(() => (process.env.COMET_HOME = tempFolder("home")))

test("an empty window when nothing is saved", () => {
  expect(loadWindowState(windowStatePath())).toEqual(emptyWindowState())
})

test("saves and loads slim window chrome across projects with tabThreads pointers", () => {
  const comet = { id: "t1", title: "Fix tabs", project: "/work/comet", terminals: [{ id: "x1", title: "Terminal" }], panelActive: "x1", agent: "codex" as const, model: "opus", effort: "high" as const, fast: true, permissionMode: "acceptEdits" as const }
  const chatwoot = { id: "t2", title: "Inbox", project: "/work/chatwoot", terminals: [], agent: "claude" as const, model: "default", permissionMode: "default" as const }
  const state = {
    tabs: [comet, chatwoot],
    active: "t2",
    tabThreads: { t1: "thr_abc" },
    recent: ["/work/chatwoot", "/work/comet"],
    layouts: { t2: { sidebar: "support.inbox", panels: [{ panel: "support.conversation", params: { id: 1 } }], hiddenCards: [] } },
    closed: [{ tab: comet, index: 0, threadId: "thr_closed" }],
    widths: { sidebar: 280, session: 640 },
  }
  saveWindowState(windowStatePath(), state)
  expect(loadWindowState(windowStatePath())).toEqual(state)
})

test("saves a tab in every mode so that it loads again, open or closed, and plan so that a Comet from before it reads Supervised", () => {
  const tabs = PERMISSION_MODES.map((permissionMode) => ({ id: permissionMode, title: "T", project: "/work/comet", terminals: [], agent: "claude" as const, model: "opus", permissionMode }))
  const state = { ...emptyWindowState(), tabs, closed: tabs.map((tab, index) => ({ tab, index })) }
  saveWindowState(windowStatePath(), state)
  expect(loadWindowState(windowStatePath())).toEqual(state)
  const onDisk = JSON.parse(readFileSync(windowStatePath(), "utf8")) as { tabs: TabInfo[]; closed: { tab: TabInfo }[] }
  const older = PERMISSION_MODES.map((mode) => (mode === "plan" ? "default" : mode))
  expect([onDisk.tabs, onDisk.closed.map(({ tab }) => tab)].map((saved) => saved.map((t) => t.permissionMode))).toEqual([older, older])
  writeFileSync(windowStatePath(), JSON.stringify({ tabs: [tabs[0]] }))
  expect(loadWindowState(windowStatePath()).tabs).toEqual([tabs[0]!])
})

test("drops a saved tab that is not whole", () => {
  const whole = { id: "t1", title: "Fix tabs", project: "/work/comet", terminals: [], agent: "codex" as const, model: "opus", permissionMode: "default" as const }
  const partial = Object.keys(whole).filter((field) => field !== "agent").map((field) => Object.fromEntries(Object.entries(whole).filter(([key]) => key !== field)))
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [null, ...partial, whole], tabThreads: {}, recent: [] }))
  expect(loadWindowState(windowStatePath()).tabs).toEqual([whole])
})

test("a tab saved before Comet ran more than one agent runs Claude Code, open or closed", () => {
  const { agent: _, ...old } = { id: "t1", title: "Fix tabs", project: "/work/comet", terminals: [], agent: "codex" as const, model: "opus", permissionMode: "default" as const }
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [old], tabThreads: {}, recent: [], closed: [{ tab: old, index: 0 }] }))
  const loaded = loadWindowState(windowStatePath())
  expect(loaded.tabs).toEqual([{ ...old, agent: "claude" as const }])
  expect(loaded.closed).toEqual([{ tab: { ...old, agent: "claude" as const }, index: 0 }])
})

test("reads each part of a broken window that has the wrong shape as empty, and keeps what is whole", () => {
  const tab = { id: "t1", title: "Fix tabs", project: "/work/comet", terminals: [], agent: "codex" as const, model: "opus", permissionMode: "default" as const }
  const empty = emptyWindowState()
  const broken = { tabs: "t1", active: 1, tabThreads: "t1", recent: [1, "/work/comet"], layouts: "l", closed: [null, { tab, index: 1.5 }, { tab, index: 2 }] }
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify(broken))
  expect(loadWindowState(windowStatePath())).toEqual({ ...empty, recent: ["/work/comet"], closed: [{ tab, index: 2 }] })
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabThreads: null, layouts: null }))
  expect(loadWindowState(windowStatePath())).toEqual(empty)
})

test("keeps only the pane widths that are a positive number of points", () => {
  expect(paneWidths({ sidebar: 280, session: "wide", extra: 1 })).toEqual({ sidebar: 280 })
  expect(paneWidths({ sidebar: -10, session: Number.NaN })).toEqual({})
  expect(paneWidths(null)).toEqual({})
  expect(paneWidths({ sidebar: Number.POSITIVE_INFINITY })).toEqual({})
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [], tabThreads: {}, recent: [], widths: { session: 0 } }))
  expect(loadWindowState(windowStatePath()).widths).toEqual({})
})

test("a dev Comet keeps its window apart from the installed Comet's", () => {
  const home = process.env.COMET_HOME!
  saveWindowState(windowStatePath(), { ...emptyWindowState(), recent: ["/work/installed"] })
  process.env.COMET_INSTANCE = "dev"
  try {
    saveWindowState(windowStatePath(), { ...emptyWindowState(), recent: ["/work/dev"] })
    expect(existsSync(join(home, "dev", "window.json"))).toBe(true)
    expect(loadWindowState(windowStatePath()).recent).toEqual(["/work/dev"])
  } finally {
    delete process.env.COMET_INSTANCE
  }
  expect(loadWindowState(windowStatePath()).recent).toEqual(["/work/installed"])
})
