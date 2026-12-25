import { expect, test, afterEach } from "bun:test"
import type { ImageAttachment, ThreadItem } from "@comet/protocol"
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, useTempHome } from "../test-support"
import { blobsDir } from "./blobs"
import { handoffPrompt } from "./handoff"
import { LoopStore, threadKey, type StoredTask } from "./store"

useTempHome()

const PNG_BASE64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 5, 6, 7, 8]).toString("base64")
const PNG: ImageAttachment = { mediaType: "image/png", data: PNG_BASE64 }

const TASK: StoredTask = { model: "opus", effort: "high", role: "reviewer", run: 1, requestId: "req-1" }

const stores: LoopStore[] = []
function openStore(path?: string): LoopStore {
  const store = new LoopStore(path)
  stores.push(store)
  return store
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})

test("enables WAL mode, upserts items preserving order, strips handoff/skill wrappers, and externalizes blobs", () => {
  const store = openStore()
  const mode = store.db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode
  expect(mode?.toLowerCase()).toBe("wal")

  const project = "/work/app"
  const wrapped = handoffPrompt(
    [
      { type: "user", id: "u0", text: "Earlier" },
      { type: "text", id: "a0", text: "Done", done: true },
    ],
    "Codex",
    "<comet-skill>\nSkill: review\nInstructions here\n</comet-skill>\n\nContinue work",
  )

  store.upsertItem("claude", "s1", project, { type: "user", id: "u1", text: wrapped, images: [PNG], at: 1000 })
  store.upsertItem("claude", "s1", project, { type: "tool", id: "t1", name: "Bash", summary: "ls", kind: "command", label: "Running ls" })
  store.upsertItem("claude", "s1", project, { type: "text", id: "a1", text: "Checking", done: true, at: 1500 })
  store.upsertItem("claude", "s1", project, { type: "tool", id: "t1", name: "Bash", summary: "ls", kind: "command", label: "Ran ls", result: { output: "ok", isError: false } })
  store.upsertItem("claude", "s1", project, { type: "permission", id: "p1", requestId: "p1", tool: "Bash", kind: "command", detail: "rm", allowSession: false })

  const rawPayloads = store.db.query<{ payload_json: string }, [string]>("SELECT payload_json FROM items WHERE thread_id = ?").all(threadKey("claude", "s1"))
  expect(rawPayloads.map((row) => row.payload_json).join("\n")).not.toContain(PNG_BASE64)

  expect(store.getItems("claude", "s1")).toEqual([
    { type: "user", id: "u1", text: "Continue work", images: [PNG], at: 1000 },
    { type: "tool", id: "t1", name: "Bash", summary: "ls", kind: "command", label: "Ran ls", result: { output: "ok", isError: false } },
    { type: "text", id: "a1", text: "Checking", done: true, at: 1500 },
  ])
  expect(store.list("claude", project)).toMatchObject([{ id: "s1", title: "Continue work" }])
})

test("buffers pre-bind recorder events and accumulates text.delta without per-token SQLite writes", () => {
  const store = openStore(":memory:")
  const rec = store.recorder("antigravity", "/repo", {
    settings: { agent: "antigravity", model: "default", permissionMode: "default" },
    onSessionId: () => {},
  })!
  expect(store.recorder("antigravity", "/repo", { settings: { agent: "antigravity", model: "default", permissionMode: "default" }, onSessionId: () => {}, ephemeral: true })).toBeUndefined()

  rec.take({ kind: "item", item: { type: "user", id: "u1", text: "Hello", at: 1 } })
  rec.take({ kind: "item", item: { type: "text", id: "a1", text: "Hi", done: false } })
  rec.take({ kind: "text.delta", id: "a1", delta: " there" })
  expect(store.hasItems("antigravity", "s-live")).toBe(false)

  rec.bind("s-live")
  rec.take({ kind: "text.delta", id: "a1", delta: "!" })
  const beforeEnd = store.getItems("antigravity", "s-live")
  expect(beforeEnd.find((item) => item.id === "a1")).toEqual({ type: "text", id: "a1", text: "Hi", done: false })

  rec.take({ kind: "status", busy: false })
  const afterEnd = store.getItems("antigravity", "s-live")
  expect(afterEnd).toEqual([
    { type: "user", id: "u1", text: "Hello", at: 1 },
    { type: "text", id: "a1", text: "Hi there!", done: true },
  ])
})

test("supports truncateFrom, turn_changes, changedByOthers, copyItems, checkpoints, and moveThread", () => {
  const store = openStore(":memory:")
  store.importItems("claude", "c1", "/repo", [
    { type: "user", id: "m1", text: "First", at: 100 },
    { type: "text", id: "r1", text: "One", done: true },
    { type: "user", id: "m2", text: "Second", at: 200 },
    { type: "text", id: "r2", text: "Two", done: true },
  ])
  store.saveTurnChanges("claude", "c1", "/repo", "m1", [{ path: "a.ts", status: "modified", additions: 1, deletions: 0 }], 150, "res1")
  store.saveTurnChanges("claude", "c1", "/repo", "m2", [{ path: "b.ts", status: "modified", additions: 2, deletions: 0 }], 250, "res2")
  store.saveTurnChanges("codex", "x2", "/repo", "xm1", [{ path: "a.ts", status: "modified", additions: 3, deletions: 1 }], 300, "xres1")

  expect(store.changedByOthers(["/repo"], threadKey("claude", "c1"), 100, new Set(["a.ts", "b.ts"]))).toEqual(["a.ts"])
  expect(store.getTurnChanges("claude", "c1").byResult["res1"]?.messageId).toBe("m1")

  store.copyItems("claude", "c1", "claude", "c1-fork", "/repo")
  expect(store.getItems("claude", "c1-fork").map((item) => item.id)).toEqual(["m1", "r1", "m2", "r2"])
  expect(store.getTurnChanges("claude", "c1-fork").byMessage["m2"]).toEqual([{ path: "b.ts", status: "modified", additions: 2, deletions: 0 }])

  const withoutThirdParty = store.changedByOthers(["/repo"], threadKey("claude", "c1"), 100, new Set(["b.ts"]))
  expect(withoutThirdParty).toEqual([])
  expect(store.changedByOthers(["/repo"], threadKey("claude", "c1-fork"), 100, new Set(["b.ts"]), new Set(["m2"]))).toEqual([])

  store.saveTurnChanges("claude", "c1-fork", "/repo", "m3-fork", [{ path: "b.ts", status: "modified", additions: 1, deletions: 0 }], 400, "res3")
  expect(store.changedByOthers(["/repo"], threadKey("claude", "c1"), 100, new Set(["b.ts"]))).toEqual(["b.ts"])

  store.truncateFrom("claude", "c1", "m2")
  expect(store.getItems("claude", "c1").map((item) => item.id)).toEqual(["m1", "r1"])
  expect(Object.keys(store.getTurnChanges("claude", "c1").byMessage)).toEqual(["m1"])

  store.setCheckpoints("claude", "c1", "/repo", { threadStart: "sha0", turnFrom: "sha0", turnTo: "sha1", branch: "feat" })
  store.moveThread("claude", "c1", "/repo-wt", "m1")
  expect(store.getThread("claude", "c1")).toMatchObject({
    project: "/repo-wt",
    originProject: "/repo",
    movedAt: "m1",
    threadStart: "sha0",
    turnFrom: "sha0",
    turnTo: "sha1",
    branch: "feat",
  })
  expect(store.listInFolders(["/repo-wt"]).map((t) => t.nativeSessionId)).toEqual(["c1"])
})

test("persists queues with externalized blobs, holds queues, deletes threads, and sweeps orphan blobs", async () => {
  const orphanBase64 = Buffer.from([137, 80, 78, 71, 9, 8, 7, 6]).toString("base64")
  const orphanPng: ImageAttachment = { mediaType: "image/png", data: orphanBase64 }
  const store = openStore()
  store.setQueue("tab-1", [{ id: "q1", text: "Look", images: [orphanPng], newWorktree: true }], false)
  const rawQueue = store.db.query<{ blobs_json: string }, [string]>("SELECT blobs_json FROM queue WHERE owner_id = ?").get("tab-1")
  expect(rawQueue?.blobs_json).not.toContain(orphanBase64)
  expect(store.getQueue("tab-1")).toEqual({ messages: [{ id: "q1", text: "Look", images: [orphanPng], newWorktree: true }], held: false })

  store.holdAllQueues()
  expect(store.getQueue("tab-1").held).toBe(true)

  const [blobName] = store.blobs.externalize([orphanPng]).map((b) => b.id)
  const blobPath = join(blobsDir(), blobName!)
  store.deleteQueue("tab-1")
  expect(existsSync(blobPath)).toBe(true)

  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000)
  utimesSync(blobPath, twoHoursAgo, twoHoursAgo)
  expect(await store.sweepBlobs(60 * 60_000)).toBe(1)
  expect(existsSync(blobPath)).toBe(false)

  store.upsertItem("codex", "x-del", "/repo", { type: "user", id: "u1", text: "Delete me" })
  store.delete("codex", "x-del")
  expect(store.isDeleted("codex", "x-del")).toBe(true)
  expect(store.list("codex", "/repo")).toEqual([])
})

test("imports legacy antigravity JSON thread records once idempotently", () => {
  const folder = tempFolder("legacy-agy")
  const items: ThreadItem[] = [
    { type: "user", id: "u1", text: "Explain dag.test.ts" },
    { type: "text", id: "a1", text: "It enforces DAG rules.", done: true },
  ]
  writeFileSync(join(folder, "s-legacy.json"), JSON.stringify({ dir: "/repo/a", title: "Explain dag.test.ts", updatedAt: 12345, items }))
  mkdirSync(join(folder, "nested"), { recursive: true })
  writeFileSync(join(folder, "broken.json"), "{bad")

  const store = openStore(":memory:")
  expect(store.importLegacyAntigravityThreads(folder)).toBe(1)
  expect(store.getItems("antigravity", "s-legacy")).toEqual(items)
  expect(store.list("antigravity", "/repo/a")).toMatchObject([{ id: "s-legacy", title: "Explain dag.test.ts", updatedAt: 12345 }])

  writeFileSync(join(folder, "s-ignored.json"), JSON.stringify({ dir: "/repo/a", title: "Late", updatedAt: 99999, items }))
  expect(store.importLegacyAntigravityThreads(folder)).toBe(0)
  expect(store.hasItems("antigravity", "s-ignored")).toBe(false)
})

test("buffers thought.delta tokens in recorder and flushes on status idle", () => {
  const store = openStore(":memory:")
  const rec = store.recorder("antigravity", "/repo", {
    settings: { agent: "antigravity", model: "default", permissionMode: "default" },
    onSessionId: () => {},
  })!
  rec.bind("s-thought")
  rec.take({ kind: "item", item: { type: "user", id: "u1", text: "Think", at: 1 } })
  rec.take({ kind: "item", item: { type: "thinking", id: "th1", text: "First", kind: "thought", label: "First" } })
  rec.take({ kind: "thought.delta", id: "th1", delta: " step.", label: "First step." })
  expect(store.getItems("antigravity", "s-thought")[1]).toEqual({ type: "thinking", id: "th1", text: "First", kind: "thought", label: "First" })
  rec.take({ kind: "status", busy: false })
  expect(store.getItems("antigravity", "s-thought")[1]).toEqual({ type: "thinking", id: "th1", text: "First step.", kind: "thought", label: "First step." })
})

test("migrates older DBs without replay_reason or turn_checkpoints", () => {
  const dbPath = join(tempFolder("migrate"), "legacy.db")
  const raw = new Database(dbPath, { create: true })
  raw.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      origin_project TEXT NOT NULL,
      driver TEXT NOT NULL,
      native_session_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      branch TEXT,
      forked_from TEXT,
      handoff_from TEXT,
      moved_at_msg_id TEXT,
      thread_start_sha TEXT,
      turn_from_sha TEXT,
      turn_to_sha TEXT,
      context_json TEXT,
      updated_at INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      UNIQUE(driver, native_session_id)
    );
  `)
  raw.close()

  const store = openStore(dbPath)
  store.upsertItem("antigravity", "s1", "/repo", { type: "user", id: "u1", text: "Hi" })
  store.setReplayReason("antigravity", "s1", "rewind")
  store.saveTurnCheckpoint("antigravity", "s1", "/repo", "u1", "pre-sha", "post-sha")
  expect(store.getThread("antigravity", "s1")?.replayReason).toBe("rewind")
  expect(store.getTurnCheckpoint("antigravity", "s1", "u1")).toBe("pre-sha")
})

test("supports createFork, in-place recorder threadId binding, sliced copyItems, turn_checkpoints, allCheckpoints, and whole-checkout changedByOthers", () => {
  const store = openStore(":memory:")
  const origId = store.ensureByNative("antigravity", "s-orig", "/repo")
  store.importItemsById(origId, [
    { type: "user", id: "u1", text: "Turn 1", images: [PNG], at: 10 },
    { type: "user", id: "u1-steer", text: "Steer 1", steered: true, at: 15 },
    { type: "text", id: "a1", text: "Answer 1", done: true },
    { type: "result", id: "r1", durationMs: 1, isError: false },
    { type: "user", id: "u2", text: "Turn 2", at: 20 },
    { type: "text", id: "a2", text: "Answer 2", done: true },
  ])
  store.saveTurnChangesById(origId, "/repo", "u1", [{ path: "a.ts", status: "modified", additions: 1, deletions: 0 }], 18, "r1")
  store.saveTurnChangesById(origId, "/repo", "u2", [{ path: "b.ts", status: "modified", additions: 1, deletions: 0 }], 25)
  store.saveTurnCheckpointById(origId, "/repo", "u1", "sha-pre-1", "sha-post-1")
  store.saveTurnCheckpointById(origId, "/repo", "u2", "sha-pre-2", "sha-post-2")
  store.updateThreadById(origId, { threadStart: "sha-pre-1", turnFrom: "sha-pre-2", turnTo: "sha-post-2", branch: "feat" })

  const otherId = store.ensureByNative("codex", "other-s", "/repo")
  store.saveTurnChangesById(otherId, "/repo", "ou1", [{ path: "unrelated.ts", status: "modified", additions: 1, deletions: 0 }], 50)
  expect(store.changedByOthers(["/repo"], origId, 20, new Set(["a.ts"]))).toEqual([])
  expect(store.changedByOthers(["/repo"], origId, 20)).toEqual(["unrelated.ts"])

  const forkId = store.createFork(origId, {
    agent: "antigravity",
    project: "/repo",
    title: "Turn 1 (fork)",
    upToMessageId: "u1",
    replayReason: "fork",
  })
  const childOfFork = store.createThread({ project: "/repo", agent: "antigravity", nativeSessionId: "child-of-fork", forkedFrom: forkId })
  const handed = store.createThread({ project: "/repo", agent: "claude", nativeSessionId: "handed", handoff: { from: forkId } })

  expect(store.getItemsById(forkId).map((i) => i.id)).toEqual(["u1", "u1-steer", "a1", "r1"])
  expect(Object.keys(store.getTurnChangesById(forkId).byMessage)).toEqual(["u1"])
  expect(store.getTurnCheckpointById(forkId, "u1")).toBe("sha-pre-1")
  expect(store.getTurnCheckpointById(forkId, "u2")).toBeUndefined()
  expect(store.getThreadById(forkId)).toMatchObject({ branch: "feat", replayReason: "fork", title: "Turn 1 (fork)", forkedFrom: origId })

  store.delete("antigravity", "s-bound")
  const rec = store.recorder("antigravity", "/repo", {
    threadId: forkId,
    settings: { agent: "antigravity", model: "default", permissionMode: "default" },
    onSessionId: () => {},
  })!
  rec.take({ kind: "item", item: { type: "user", id: "u3", text: "Continue fork", at: 30 } })
  rec.bind("s-bound")
  rec.take({ kind: "status", busy: false })

  expect(store.getThreadById(forkId)).toMatchObject({
    id: forkId,
    nativeSessionId: "s-bound",
    title: "Turn 1 (fork)",
    branch: "feat",
    forkedFrom: origId,
  })
  expect(store.getThreadById(forkId)?.replayReason).toBeUndefined()
  expect(store.findByNative("antigravity", "s-bound")?.id).toBe(forkId)
  expect(store.getItemsById(forkId).map((i) => i.id)).toEqual(["u1", "u1-steer", "a1", "r1", "u3"])
  expect(store.getItemsById(forkId)[0]).toEqual({ type: "user", id: "u1", text: "Turn 1", images: [PNG], at: 10 })
  expect(store.getTurnCheckpointById(forkId, "u1")).toBe("sha-pre-1")
  expect(store.getThreadById(childOfFork)?.forkedFrom).toBe(forkId)
  expect(store.getThreadById(handed)?.handoff?.from).toBe(forkId)

  store.updateThreadById(forkId, { replayReason: "rewind" })
  store.bindNativeSession(forkId, "antigravity", "s-bound", "/repo")
  expect(store.getThreadById(forkId)?.replayReason).toBeUndefined()
  expect(store.getItemsById(forkId).map((i) => i.id)).toEqual(["u1", "u1-steer", "a1", "r1", "u3"])

  const all = store.allCheckpoints()
  expect(all).toHaveLength(1)
  expect(new Set(all[0]!.commits)).toEqual(new Set(["sha-pre-1", "sha-post-1", "sha-pre-2", "sha-post-2"]))

  store.truncateFromById(origId, "u2")
  expect(store.getTurnCheckpointById(origId, "u2")).toBeUndefined()
  expect(store.getTurnCheckpointById(origId, "u1")).toBe("sha-pre-1")
})

test("migrates a v1 comet.db schema to the current one preserving threads, items, checkpoints, changes, queues, and blobs", () => {
  const dbPath = join(tempFolder("v1-db"), "comet.db")
  const v1 = new Database(dbPath, { create: true })
  v1.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('schema_version', '1');
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      origin_project TEXT NOT NULL,
      driver TEXT NOT NULL,
      native_session_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      branch TEXT,
      forked_from TEXT,
      handoff_from TEXT,
      moved_at_msg_id TEXT,
      thread_start_sha TEXT,
      turn_from_sha TEXT,
      turn_to_sha TEXT,
      context_json TEXT,
      replay_reason TEXT,
      updated_at INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      UNIQUE(driver, native_session_id)
    );
    CREATE TABLE items (
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      id TEXT NOT NULL,
      turn_id TEXT,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (thread_id, id)
    );
    CREATE TABLE turn_changes (
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL,
      result_id TEXT,
      project TEXT NOT NULL,
      ended_at INTEGER NOT NULL,
      files_json TEXT NOT NULL,
      PRIMARY KEY (thread_id, message_id)
    );
    CREATE TABLE turn_checkpoints (
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL,
      project TEXT NOT NULL,
      pre_sha TEXT NOT NULL,
      post_sha TEXT,
      PRIMARY KEY (thread_id, message_id)
    );
    CREATE TABLE queue (
      owner_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      id TEXT NOT NULL,
      text TEXT NOT NULL,
      blobs_json TEXT NOT NULL DEFAULT '[]',
      new_worktree INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (owner_id, id)
    );
    CREATE TABLE queue_state (owner_id TEXT PRIMARY KEY, held INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE blob_refs (owner_id TEXT NOT NULL, blob_id TEXT NOT NULL, PRIMARY KEY (owner_id, blob_id));
  `)
  const v1Id = threadKey("codex", "s-v1")
  v1.query(
    `INSERT INTO threads (id, project, origin_project, driver, native_session_id, title, branch, handoff_from, thread_start_sha, updated_at, deleted)
     VALUES (?, '/repo', '/repo', 'codex', 's-v1', 'Legacy v1', 'main', 'claude\nc-prev', 'sha-0', 1000, 0)`,
  ).run(v1Id)
  v1.query(
    `INSERT INTO items (thread_id, seq, id, turn_id, kind, payload_json)
     VALUES (?, 1, 'u1', 'u1', 'user', ?)`,
  ).run(v1Id, JSON.stringify({ type: "user", id: "u1", text: "Hello v1" }))
  v1.query(
    `INSERT INTO turn_checkpoints (thread_id, message_id, project, pre_sha, post_sha)
     VALUES (?, 'u1', '/repo', 'sha-pre', 'sha-post')`,
  ).run(v1Id)
  v1.close()

  const store = openStore(dbPath)
  expect(store.db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value).toBe("4")
  expect(store.db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'blob_refs'").get()).toBeNull()
  const meta = store.getThreadById(v1Id)
  expect(meta).toMatchObject({
    id: v1Id,
    agent: "codex",
    nativeSessionId: "s-v1",
    title: "Legacy v1",
    branch: "main",
    handoff: { from: "claude\nc-prev" },
    threadStart: "sha-0",
  })
  expect(store.getItemsById(v1Id)).toEqual([{ type: "user", id: "u1", text: "Hello v1" }])
  expect(store.getTurnCheckpointById(v1Id, "u1")).toBe("sha-pre")
  const task = store.createThread({ project: "/repo", agent: "claude", parentThreadId: v1Id, task: TASK })
  store.upsertItemById(task, { type: "user", id: "t1", text: "Go" })
  expect(store.listTasks(v1Id)).toMatchObject([{ id: task, task: TASK }])
  store.db.exec("UPDATE meta SET value = '1' WHERE key = 'schema_version'")
  store.close()
  expect(openStore(dbPath).listTasks(v1Id)).toMatchObject([{ id: task, task: TASK }])
})

test("supports first-class immutable threadId lifecycle, bindNativeSession, createFork, keyed_threads, and moveQueue", () => {
  const store = openStore(":memory:")

  const id = store.createThread({ project: "/repo", agent: "antigravity", threadStart: "sha-start", branch: "main", pluginKey: "conv-1" })
  expect(id.startsWith("thr_")).toBe(true)
  expect(store.getThreadById(id)).toMatchObject({ id, project: "/repo", agent: "antigravity", threadStart: "sha-start", branch: "main", pluginKey: "conv-1" })
  expect(store.getThreadById(id)?.nativeSessionId).toBeUndefined()

  store.saveTurnCheckpointById(id, "/repo", "u1", "sha-start")
  expect(store.getTurnCheckpointById(id, "u1")).toBe("sha-start")

  const rec = store.recorder("antigravity", "/repo", {
    threadId: id,
    settings: { agent: "antigravity", model: "default", permissionMode: "default" },
    onSessionId: () => {},
  })!
  rec.take({ kind: "item", item: { type: "user", id: "u1", text: "Start", at: 10 } })
  rec.take({ kind: "item", item: { type: "text", id: "a1", text: "Reply", done: true } })
  rec.bind("agy-1")
  rec.take({ kind: "status", busy: false })

  expect(store.getThreadById(id)?.nativeSessionId).toBe("agy-1")
  expect(store.findByNative("antigravity", "agy-1")?.id).toBe(id)
  expect(store.resolveThread("antigravity", id)?.id).toBe(id)
  expect(store.resolveThread("antigravity", "agy-1")?.id).toBe(id)
  expect(store.getItemsById(id).map((i) => i.id)).toEqual(["u1", "a1"])

  const forkId = store.createFork(id, {
    agent: "antigravity",
    project: "/repo",
    title: "Start (fork)",
    upToMessageId: "u1",
    replayReason: "fork",
  })
  expect(forkId).not.toBe(id)
  expect(store.getThreadById(forkId)).toMatchObject({
    id: forkId,
    forkedFrom: id,
    replayReason: "fork",
    branch: "main",
    title: "Start (fork)",
  })
  expect(store.getThreadById(forkId)?.nativeSessionId).toBeUndefined()
  expect(store.getItemsById(forkId).map((i) => i.id)).toEqual(["u1", "a1"])
  expect(store.getTurnCheckpointById(forkId, "u1")).toBe("sha-start")

  store.bindNativeSession(forkId, "antigravity", "agy-2", "/repo")
  expect(store.getThreadById(forkId)).toMatchObject({ id: forkId, nativeSessionId: "agy-2", forkedFrom: id })
  expect(store.getThreadById(forkId)?.replayReason).toBeUndefined()
  expect(store.getItemsById(forkId).map((i) => i.id)).toEqual(["u1", "a1"])

  store.setKeyedThread("/repo", "conv-1", id)
  expect(store.getKeyedThread("/repo", "conv-1")?.id).toBe(id)
  expect(store.takeKeyedThread("/repo", "conv-1")?.id).toBe(id)
  expect(store.getKeyedThread("/repo", "conv-1")).toBeUndefined()

  store.setQueue("tab:a", [{ id: "q1", text: "Wait", images: [PNG] }], false)
  store.moveQueue("tab:a", "key:/repo\nconv-1", true)
  expect(store.getQueue("tab:a")).toEqual({ messages: [], held: false })
  expect(store.getQueue("key:/repo\nconv-1")).toEqual({ messages: [{ id: "q1", text: "Wait", images: [PNG] }], held: true })
})

test("sweepBlobs derives live references from items and queues without blob_refs", async () => {
  const store = openStore()
  const itemImg: ImageAttachment = { mediaType: "image/png", data: Buffer.from([137, 80, 78, 71, 1, 1, 1, 1]).toString("base64") }
  const queueImg: ImageAttachment = { mediaType: "image/png", data: Buffer.from([137, 80, 78, 71, 2, 2, 2, 2]).toString("base64") }
  const orphanImg: ImageAttachment = { mediaType: "image/png", data: Buffer.from([137, 80, 78, 71, 3, 3, 3, 3]).toString("base64") }

  const id = store.createThread({ project: "/repo", agent: "codex" })
  store.upsertItemById(id, { type: "user", id: "u1", text: "with image", images: [itemImg] })
  store.setQueue("tab:1", [{ id: "q1", text: "queued", images: [queueImg] }], false)
  store.moveQueue("tab:1", "tab:2", true)
  const [itemRef, queueRef, orphanRef] = store.blobs.externalize([itemImg, queueImg, orphanImg])

  const old = new Date(Date.now() - 2 * 60 * 60_000)
  for (const ref of [itemRef!, queueRef!, orphanRef!]) utimesSync(join(blobsDir(), ref.id), old, old)

  expect(await store.sweepBlobs(60 * 60_000)).toBe(1)
  expect(existsSync(join(blobsDir(), itemRef!.id))).toBe(true)
  expect(existsSync(join(blobsDir(), queueRef!.id))).toBe(true)
  expect(existsSync(join(blobsDir(), orphanRef!.id))).toBe(false)

  expect(store.removeQueueItem("tab:2", "q1")).toBe("empty")
  expect(await store.sweepBlobs(60 * 60_000)).toBe(1)
  expect(existsSync(join(blobsDir(), queueRef!.id))).toBe(false)
})

test("hasMessageById distinguishes user turns from non-user items, unknown IDs, and closed stores", () => {
  const store = openStore()
  const id = store.createThread({ project: "/repo", agent: "codex" })
  store.upsertItemById(id, { type: "user", id: "u1", text: "Hi" })
  store.upsertItemById(id, { type: "text", id: "a1", text: "Hello", done: true })

  expect(store.hasMessageById(id, "u1")).toBe(true)
  expect(store.hasMessageById(id, "a1")).toBe(false)
  expect(store.hasMessageById(id, "missing")).toBe(false)
  expect(store.hasMessageById("unknown-thread", "u1")).toBe(false)

  store.close()
  expect(store.hasMessageById(id, "u1")).toBe(false)
})

test("creates, reads and patches a task row", () => {
  const store = openStore(":memory:")
  const parent = store.createThread({ project: "/repo", agent: "claude" })
  const id = store.createThread({ project: "/repo", agent: "codex", title: "Review", parentThreadId: parent, task: TASK, updatedAt: 5 })
  expect(store.getThreadById(id)).toEqual({ id, project: "/repo", originProject: "/repo", agent: "codex", title: "Review", parentThreadId: parent, task: TASK, updatedAt: 5 })
  const done: StoredTask = { ...TASK, run: 2, result: { run: 2, status: "completed", summary: "Fine", at: 9, delivered: true } }
  store.updateThreadById(id, { task: done })
  expect(store.getThreadById(id)).toMatchObject({ parentThreadId: parent, task: done, updatedAt: 5 })
  expect(store.getThreadById(parent)).not.toContainAnyKeys(["parentThreadId", "task"])
})

test("a version 3 database gains the task columns, and one an older Comet marked version 3 again keeps them", () => {
  const dbPath = join(tempFolder("v3-db"), "comet.db")
  const fresh = new LoopStore(dbPath)
  fresh.createThread({ id: "old", project: "/repo", agent: "claude" })
  fresh.db.exec("DROP INDEX idx_threads_parent; ALTER TABLE threads DROP COLUMN parent_thread_id; ALTER TABLE threads DROP COLUMN task_json; UPDATE meta SET value = '3' WHERE key = 'schema_version'")
  fresh.close()

  const upgraded = new LoopStore(dbPath)
  const task = upgraded.createThread({ project: "/repo", agent: "codex", parentThreadId: "old", task: TASK })
  expect(upgraded.db.query("SELECT 1 FROM sqlite_master WHERE name = 'idx_threads_parent'").get()).not.toBeNull()
  upgraded.close()

  const again = new LoopStore(dbPath)
  expect(again.listTasks("old").map((t) => t.id)).toEqual([task])
  again.db.exec("UPDATE meta SET value = '3' WHERE key = 'schema_version'")
  again.close()

  expect(openStore(dbPath).listTasks("old")).toMatchObject([{ id: task, task: TASK }])
})

test("thread lists leave out tasks", () => {
  const store = openStore(":memory:")
  const parent = store.createThread({ project: "/repo", agent: "antigravity", nativeSessionId: "p" })
  store.createThread({ project: "/repo", agent: "antigravity", nativeSessionId: "c", parentThreadId: parent, task: TASK })
  expect(store.list("antigravity", "/repo").map((t) => t.id)).toEqual(["p"])
  expect(store.listInFolders(["/repo"]).map((t) => t.id)).toEqual([parent])
})

test("listTasks lists newest first, follows handoffs back, and stops at a legacy reference, a cycle and a fork", () => {
  const store = openStore(":memory:")
  const thread = (id: string, extra: object = {}) => store.createThread({ id, project: "/repo", agent: "claude", ...extra })
  const task = (id: string, parentThreadId: string, updatedAt: number) => thread(id, { parentThreadId, task: TASK, updatedAt })
  const tasks = (id: string) => store.listTasks(id).map((t) => t.id)
  thread("first", { handoff: { from: "codex\ngone" } })
  thread("second", { handoff: { from: "first" } })
  thread("third", { handoff: { from: "second" } })
  task("t1", "first", 10)
  task("t2", "third", 20)
  task("t3", "second", 30)
  task("nested", "t1", 40)
  expect(tasks("third")).toEqual(["t3", "t2", "t1"])
  expect(tasks("second")).toEqual(["t3", "t1"])
  expect(tasks("first")).toEqual(["t1"])

  thread("fork", { forkedFrom: "third", handoff: { from: "second" } })
  task("t4", "fork", 50)
  thread("fork-switched", { handoff: { from: "fork" } })
  expect(tasks("fork")).toEqual(["t4"])
  expect(tasks("fork-switched")).toEqual(["t4"])

  store.updateThreadById("first", { handoff: { from: "third" } })
  expect(tasks("third")).toEqual(["t3", "t2", "t1"])
})

test("deleting a thread deletes its tasks and theirs, and leaves a tombstone for each native session", () => {
  const store = openStore(":memory:")
  const parent = store.createThread({ project: "/repo", agent: "claude", nativeSessionId: "p" })
  const child = store.createThread({ project: "/repo", agent: "codex", nativeSessionId: "c", parentThreadId: parent, task: TASK })
  const grandchild = store.createThread({ project: "/repo", agent: "claude", parentThreadId: child, task: TASK })
  const other = store.createThread({ project: "/repo", agent: "claude", nativeSessionId: "o" })
  store.upsertItemById(grandchild, { type: "user", id: "u1", text: "Go" })
  expect(store.tasksUnder(parent).map((t) => t.id)).toEqual([grandchild, child])

  store.deleteById(parent)
  expect([parent, child, grandchild].map((id) => store.getThreadById(id))).toEqual([undefined, undefined, undefined])
  expect(store.hasItemsById(grandchild)).toBe(false)
  expect(store.isDeleted("codex", "c")).toBe(true)
  expect(store.db.query<{ id: string }, []>("SELECT id FROM threads ORDER BY rowid").all().map((r) => r.id)).toEqual([parent, child, other])
})
