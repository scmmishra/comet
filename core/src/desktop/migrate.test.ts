import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { LoopStore, loopDbPath } from "../engine/store"
import { tempFolder } from "../test-support"
import { closedQueueOwner, keyedQueueOwner, loadAndMigrateWindowState, tabQueueOwner } from "./migrate"
import { windowStatePath } from "./state"

const stores: LoopStore[] = []
function openStore(): LoopStore {
  const store = new LoopStore(loopDbPath())
  stores.push(store)
  return store
}

beforeEach(() => {
  process.env.COMET_HOME = tempFolder("migrate-home")
  delete process.env.COMET_INSTANCE
})

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  delete process.env.COMET_INSTANCE
})

const makeTab = (id: string, project: string, agent: "claude" | "codex" | "antigravity" = "claude") => ({
  id,
  title: `Tab ${id}`,
  project,
  terminals: [],
  agent,
  model: "default",
  permissionMode: "default" as const,
})

test("migrates a full legacy window.json atomically into LoopStore and rewrites slim window.json", () => {
  const store = openStore()
  const pngData = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]).toString("base64")
  const png = { mediaType: "image/png" as const, data: pngData }
  const blobRefs = store.blobs.externalize([png])

  const preId = store.ensureByNative("antigravity", "agy-1", "/work/app")
  store.importItemsById(preId, [{ type: "user", id: "u1", text: "Existing history" }])

  const legacyWindow = {
    tabs: [makeTab("t1", "/work/app", "antigravity"), makeTab("t2", "/work/app", "claude"), makeTab("t3", "/work/app", "codex")],
    active: "t1",
    recent: ["/work/app"],
    widths: { sidebar: 280 },
    layouts: { t1: { sidebar: "s", panels: [], hiddenCards: [] } },
    threads: {
      t1: {
        sessionId: "agy-1",
        agent: "antigravity",
        branch: "feat/single-store",
        threadStart: "sha-0",
        turnFrom: "sha-1",
        turnTo: "sha-2",
        turnChanges: { u1: [{ path: "a.ts", status: "modified", additions: 3, deletions: 1 }] },
        turnEnded: { u1: 5000 },
        context: { used: 1200, limit: 200_000, percent: 1 },
        queue: [{ id: "q1", text: "Queued with blob", blobs: blobRefs }],
        queueHeld: false,
        baseline: "legacy-bare-snapshot",
      },
      t2: {
        sessionId: "c-child",
        agent: "claude",
        rewind: { at: "a0", from: "u2" },
        movedAt: "u1",
        queue: [{ id: "q2", text: "Queued inline image", images: [png], newWorktree: true }],
      },
      t3: {},
    },
    keyed: {
      "/work/app\nconv-1": {
        key: "conv-1",
        sessionId: "x-parked",
        agent: "codex",
        queue: [{ id: "qk1", text: "Parked message" }],
        queueHeld: false,
      },
    },
    closed: [
      {
        tab: makeTab("t-closed", "/work/app", "codex"),
        index: 1,
        thread: {
          sessionId: "x-closed",
          agent: "codex",
          branch: "old-branch",
          queue: [{ id: "qc1", text: "Closed tab queue" }],
        },
      },
    ],
    moved: {
      "claude\nc-child": "/work/app-wt",
    },
    forks: {
      "claude\nc-child": "claude\nc-parent",
    },
    handoffs: {
      "claude\nc-child": { from: "codex\nx-origin", fromModel: "gpt-5", toModel: "opus" },
    },
  }
  const path = windowStatePath()
  writeFileSync(path, JSON.stringify(legacyWindow))

  const { state, migrated } = loadAndMigrateWindowState(path, store)
  expect(migrated).toBe(true)
  expect(state.tabs.map((t) => t.id)).toEqual(["t1", "t2", "t3"])
  expect(state.active).toBe("t1")
  expect(state.widths).toEqual({ sidebar: 280 })
  expect(state.tabThreads.t1).toBe(preId)
  expect(state.tabThreads.t2).toBeTruthy()
  expect(state.tabThreads.t3).toBeUndefined()

  const disk = JSON.parse(readFileSync(path, "utf8"))
  expect(disk.threads).toBeUndefined()
  expect(disk.keyed).toBeUndefined()
  expect(disk.keys).toBeUndefined()
  expect(disk.moved).toBeUndefined()
  expect(disk.forks).toBeUndefined()
  expect(disk.handoffs).toBeUndefined()
  expect(disk.closed[0].thread).toBeUndefined()
  expect(disk.closed[0].threadId).toBeTruthy()

  expect(store.getItemsById(preId)).toEqual([{ type: "user", id: "u1", text: "Existing history" }])
  expect(store.getThreadById(preId)).toMatchObject({
    id: preId,
    agent: "antigravity",
    nativeSessionId: "agy-1",
    branch: "feat/single-store",
    threadStart: "sha-0",
    turnFrom: "sha-1",
    turnTo: "sha-2",
    context: { used: 1200, limit: 200_000, percent: 1 },
  })
  expect(store.getTurnChangesById(preId).byMessage).toEqual({
    u1: [{ path: "a.ts", status: "modified", additions: 3, deletions: 1 }],
  })
  expect(store.getTurnChangesById(preId).endedAtByMessage).toEqual({ u1: 5000 })
  expect(store.getQueue(state.tabThreads.t1!)).toEqual({
    messages: [{ id: "q1", text: "Queued with blob", images: [png] }],
    held: true,
  })

  const t2Meta = store.getThreadById(state.tabThreads.t2!)!
  const parentMeta = store.findByNative("claude", "c-parent")!
  const originMeta = store.findByNative("codex", "x-origin")!
  expect(t2Meta).toMatchObject({
    agent: "claude",
    nativeSessionId: "c-child",
    project: "/work/app-wt",
    forkedFrom: parentMeta.id,
    handoff: { from: originMeta.id, fromModel: "gpt-5", toModel: "opus" },
    rewind: { at: "a0", from: "u2" },
    movedAt: "u1",
  })
  expect(store.getQueue(state.tabThreads.t2!)).toEqual({
    messages: [{ id: "q2", text: "Queued inline image", images: [png], newWorktree: true }],
    held: true,
  })

  const parked = store.getKeyedThread("/work/app", "conv-1")!
  expect(parked).toMatchObject({ agent: "codex", nativeSessionId: "x-parked", pluginKey: "conv-1" })
  expect(store.getQueue(parked.id)).toEqual({
    messages: [{ id: "qk1", text: "Parked message" }],
    held: true,
  })

  const closedThread = store.getThreadById(state.closed[0]!.threadId!)!
  expect(closedThread).toMatchObject({ agent: "codex", nativeSessionId: "x-closed", branch: "old-branch" })
  expect(store.getQueue(closedThread.id)).toEqual({
    messages: [{ id: "qc1", text: "Closed tab queue" }],
    held: true,
  })

  const second = loadAndMigrateWindowState(path, store)
  expect(second.migrated).toBe(false)
  expect(second.state).toEqual(state)
})

test("migrates ancient `keys` and pre-commit `threadStart` objects, and is idempotent if re-run after crash", () => {
  const store = openStore()
  const path = windowStatePath()
  const legacyRaw = JSON.stringify({
    tabs: [makeTab("t1", "/work/app", "claude")],
    threads: { t1: { sessionId: "c1", threadStart: { tree: "old", at: 1 }, queue: [{ id: "q1", text: "Later" }] } },
    keys: { "/work/app\nconv-old": "c-keyed", "/work/app\nbad": 42 },
    recent: [],
  })
  writeFileSync(path, legacyRaw)

  const first = loadAndMigrateWindowState(path, store)
  expect(first.migrated).toBe(true)
  expect(store.getThreadById(first.state.tabThreads.t1!)?.threadStart).toBeUndefined()
  expect(store.getKeyedThread("/work/app", "conv-old")).toMatchObject({ nativeSessionId: "c-keyed", pluginKey: "conv-old" })

  writeFileSync(path, legacyRaw)
  const retry = loadAndMigrateWindowState(path, store)
  expect(retry.migrated).toBe(true)
  expect(retry.state.tabThreads.t1).toBe(first.state.tabThreads.t1)
  expect(store.getQueue(first.state.tabThreads.t1!)).toEqual({ messages: [{ id: "q1", text: "Later" }], held: true })
  expect(existsSync(path)).toBe(true)
})

test("isolates tab queues between installed and dev Comet instances sharing comet.db", () => {
  const store = openStore()
  const installedPath = windowStatePath()
  writeFileSync(
    installedPath,
    JSON.stringify({
      tabs: [makeTab("same-tab", "/work/app")],
      threads: { "same-tab": { queue: [{ id: "q-inst", text: "Installed" }] } },
    }),
  )
  const installed = loadAndMigrateWindowState(installedPath, store).state.tabThreads["same-tab"]!

  process.env.COMET_INSTANCE = "native"
  mkdirSync(join(process.env.COMET_HOME!, "native"), { recursive: true })
  const devPath = windowStatePath()
  writeFileSync(
    devPath,
    JSON.stringify({
      tabs: [makeTab("same-tab", "/work/app")],
      threads: { "same-tab": { queue: [{ id: "q-dev", text: "Dev" }] } },
    }),
  )
  const dev = loadAndMigrateWindowState(devPath, store).state.tabThreads["same-tab"]!

  expect(installed).not.toBe(dev)
  expect(store.getQueue(installed).messages.map((m) => m.text)).toEqual(["Installed"])
  expect(store.getQueue(dev).messages.map((m) => m.text)).toEqual(["Dev"])
})

test("moves the queues a slim window kept by tab, closed tab and plugin key to their threads once, held", () => {
  const store = openStore(), path = windowStatePath(), project = "/work/app"
  const [open, closed, keyed] = ["c1", "c2", "c3"].map((id) => store.ensureByNative("claude", id, project))
  store.setKeyedThread(project, "conv-1", keyed!)
  store.setQueue(open!, [{ id: "own", text: "Own" }], false)
  store.setQueue(tabQueueOwner("t1"), [{ id: "q1", text: "Open" }], false)
  store.setQueue(tabQueueOwner("t2"), [{ id: "q2", text: "No thread yet", newWorktree: true }], false)
  store.setQueue(closedQueueOwner("t3"), [{ id: "q3", text: "Closed" }], true)
  store.setQueue(closedQueueOwner("t4"), [{ id: "q4", text: "Closed, no thread" }], true)
  store.setQueue(keyedQueueOwner(project, "conv-1"), [{ id: "q5", text: "Keyed" }], false)
  writeFileSync(path, JSON.stringify({ tabs: ["t1", "t2", "t5"].map((id) => makeTab(id, project)), tabThreads: { t1: open }, closed: [{ tab: makeTab("t3", project), index: 0, threadId: closed }, { tab: makeTab("t4", project), index: 1 }], recent: [] }))

  const { state } = loadAndMigrateWindowState(path, store)
  const ids = [open!, state.tabThreads.t2!, closed!, state.closed[1]!.threadId!, keyed!]
  const queues = () => ids.map((id) => { const { messages, held } = store.getQueue(id); return [messages.map((m) => m.id), held] })
  const moved = [[["own", "q1"], true], [["q2"], true], [["q3"], true], [["q4"], true], [["q5"], true]]
  expect(queues()).toEqual(moved)
  expect(store.getQueue(ids[1]!).messages[0]).toMatchObject({ newWorktree: true })
  expect(store.getThreadById(ids[1]!)).toMatchObject({ project })
  expect(state.tabThreads.t5).toBeUndefined()
  for (const table of ["queue", "queue_state"]) expect(store.db.query(`SELECT 1 FROM ${table} WHERE owner_id NOT LIKE 'thr_%'`).all()).toEqual([])
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ tabThreads: state.tabThreads, closed: state.closed })

  expect(loadAndMigrateWindowState(path, store).state).toEqual(state)
  expect(queues()).toEqual(moved)
})

test("holds every thread's queue at launch, and leaves the queues of threads this window does not show", () => {
  const store = openStore(), path = windowStatePath()
  const [open, closed, keyed, other] = ["c1", "c2", "c3", "c4"].map((id) => store.ensureByNative("claude", id, "/work/app"))
  for (const id of [open!, closed!, keyed!, other!]) store.setQueue(id, [{ id: "q", text: "Waits" }], false)
  store.setKeyedThread("/work/app", "conv-1", keyed!)
  writeFileSync(path, JSON.stringify({ tabs: [makeTab("t1", "/work/app")], tabThreads: { t1: open }, closed: [{ tab: makeTab("t2", "/work/app"), index: 0, threadId: closed }], recent: [] }))
  loadAndMigrateWindowState(path, store)
  expect([open, closed, keyed, other].map((id) => store.getQueue(id!).held)).toEqual([true, true, true, false])
})

test("keeps both queues of two legacy tabs that ran one session", () => {
  const store = openStore(), path = windowStatePath()
  const legacy = JSON.stringify({ tabs: [makeTab("t1", "/work/app"), makeTab("t2", "/work/app")], threads: { t1: { sessionId: "c1", agent: "claude", queue: [{ id: "q1", text: "One" }] }, t2: { sessionId: "c1", agent: "claude", queue: [{ id: "q2", text: "Two" }] } }, recent: [] })
  for (let run = 0; run < 2; run++) {
    writeFileSync(path, legacy)
    const { state } = loadAndMigrateWindowState(path, store)
    expect(store.getQueue(state.tabThreads.t1!)).toEqual({ messages: [{ id: "q1", text: "One" }, { id: "q2", text: "Two" }], held: true })
  }
})
