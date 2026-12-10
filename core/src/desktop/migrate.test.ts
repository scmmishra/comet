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

  // Seed a pre-existing Antigravity thread in comet.db to verify migration merges onto the same row without duplicating items.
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
      t3: {}, // Blank unstarted tab should not create a thread row.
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

  // Rewritten window.json on disk contains ZERO legacy thread keys.
  const disk = JSON.parse(readFileSync(path, "utf8"))
  expect(disk.threads).toBeUndefined()
  expect(disk.keyed).toBeUndefined()
  expect(disk.keys).toBeUndefined()
  expect(disk.moved).toBeUndefined()
  expect(disk.forks).toBeUndefined()
  expect(disk.handoffs).toBeUndefined()
  expect(disk.closed[0].thread).toBeUndefined()
  expect(disk.closed[0].threadId).toBeTruthy()

  // t1 merged onto existing Antigravity row preserving items, checkpoints, turn_changes, context, and held blob queue.
  expect(store.getItemsById(preId)).toEqual([{ type: "user", id: "u1", text: "Existing history" }])
  expect(store.getThreadById(preId)).toMatchObject({
    id: preId,
    driver: "antigravity",
    nativeSessionId: "agy-1",
    branch: "feat/single-store",
    threadStartSha: "sha-0",
    turnFromSha: "sha-1",
    turnToSha: "sha-2",
    context: { used: 1200, limit: 200_000, percent: 1 },
  })
  expect(store.getTurnChangesById(preId).byMessage).toEqual({
    u1: [{ path: "a.ts", status: "modified", additions: 3, deletions: 1 }],
  })
  expect(store.getTurnChangesById(preId).endedAtByMessage).toEqual({ u1: 5000 })
  expect(store.getQueue(tabQueueOwner("t1"))).toEqual({
    messages: [{ id: "q1", text: "Queued with blob", images: [png] }],
    held: true,
  })

  // t2 preserved moved worktree, fork lineage, handoff, rewind, movedAt, and inline image queue.
  const t2Meta = store.getThreadById(state.tabThreads.t2!)!
  const parentMeta = store.findByNative("claude", "c-parent")!
  const originMeta = store.findByNative("codex", "x-origin")!
  expect(t2Meta).toMatchObject({
    driver: "claude",
    nativeSessionId: "c-child",
    project: "/work/app-wt",
    forkedFrom: parentMeta.id,
    handoff: { from: originMeta.id, fromModel: "gpt-5", toModel: "opus" },
    rewind: { at: "a0", from: "u2" },
    movedAtMsgId: "u1",
  })
  expect(store.getQueue(tabQueueOwner("t2"))).toEqual({
    messages: [{ id: "q2", text: "Queued inline image", images: [png], newWorktree: true }],
    held: true,
  })

  // Parked keyed thread and closed tab migrated cleanly.
  const parked = store.getKeyedThread("/work/app", "conv-1")!
  expect(parked).toMatchObject({ driver: "codex", nativeSessionId: "x-parked", pluginKey: "conv-1" })
  expect(store.getQueue(keyedQueueOwner("/work/app", "conv-1"))).toEqual({
    messages: [{ id: "qk1", text: "Parked message" }],
    held: true,
  })

  const closedThread = store.getThreadById(state.closed[0]!.threadId!)!
  expect(closedThread).toMatchObject({ driver: "codex", nativeSessionId: "x-closed", branch: "old-branch" })
  expect(store.getQueue(closedQueueOwner("t-closed"))).toEqual({
    messages: [{ id: "qc1", text: "Closed tab queue" }],
    held: true,
  })

  // Second launch reads slim window.json with migrated: false and keeps queues held.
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
  expect(store.getThreadById(first.state.tabThreads.t1!)?.threadStartSha).toBeUndefined()
  expect(store.getKeyedThread("/work/app", "conv-old")).toMatchObject({ nativeSessionId: "c-keyed", pluginKey: "conv-old" })

  // Simulate crash before slim window.json was saved by putting legacyRaw back and re-running migration.
  writeFileSync(path, legacyRaw)
  const retry = loadAndMigrateWindowState(path, store)
  expect(retry.migrated).toBe(true)
  expect(retry.state.tabThreads.t1).toBe(first.state.tabThreads.t1)
  expect(store.getQueue(tabQueueOwner("t1"))).toEqual({ messages: [{ id: "q1", text: "Later" }], held: true })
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
  loadAndMigrateWindowState(installedPath, store)
  const installedOwner = tabQueueOwner("same-tab")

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
  loadAndMigrateWindowState(devPath, store)
  const devOwner = tabQueueOwner("same-tab")

  expect(installedOwner).not.toBe(devOwner)
  expect(store.getQueue(installedOwner).messages.map((m) => m.text)).toEqual(["Installed"])
  expect(store.getQueue(devOwner).messages.map((m) => m.text)).toEqual(["Dev"])
})
