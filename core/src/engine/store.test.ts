import { describe, expect, spyOn, test, afterEach } from "bun:test"
import type { ImageAttachment, ThreadItem } from "@comet/protocol"
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, useTempHome } from "../test-support"
import { BlobStore, blobsDir } from "./blobs"
import { handoffPrompt } from "./handoff"
import { LoopStore, threadKey, type StoredTask, type StoredTaskResult } from "./store"

useTempHome()

const PNG_BASE64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 5, 6, 7, 8]).toString("base64")
const PNG: ImageAttachment = { mediaType: "image/png", data: PNG_BASE64 }

const TASK: StoredTask = { model: "opus", effort: "high", role: "reviewer", run: 1, startedAt: 1, requestId: "req-1" }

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
  store.deleteById(store.getThread("codex", "x-del")!.id)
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

  store.deleteById(store.ensureByNative("antigravity", "s-bound", "/repo"))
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
  expect(store.db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value).toBe("7")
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

  const [from, to] = [store.createThread({ project: "/repo" }), store.createThread({ project: "/repo" })]
  store.setQueue(from, [{ id: "q1", text: "Wait", images: [PNG], clientId: "cid-1" }], true)
  store.setQueue(to, [{ id: "q0", text: "First" }], false)
  store.moveQueue(from, to)
  expect(store.getQueue(from)).toEqual({ messages: [], held: false })
  expect(store.getQueue(to)).toEqual({ messages: [{ id: "q0", text: "First" }, { id: "q1", text: "Wait", images: [PNG], clientId: "cid-1" }], held: true })
  store.moveQueue(from, to)
  store.moveQueue(to, to)
  expect(store.getQueue(to).messages).toHaveLength(2)
  store.deleteById(to)
  for (const table of ["queue", "queue_state"]) expect(store.db.query(`SELECT 1 FROM ${table} WHERE owner_id = ?`).all(to)).toEqual([])
})

test("sweepBlobs derives live references from items and queues without blob_refs", async () => {
  const store = openStore()
  const itemImg: ImageAttachment = { mediaType: "image/png", data: Buffer.from([137, 80, 78, 71, 1, 1, 1, 1]).toString("base64") }
  const queueImg: ImageAttachment = { mediaType: "image/png", data: Buffer.from([137, 80, 78, 71, 2, 2, 2, 2]).toString("base64") }
  const orphanImg: ImageAttachment = { mediaType: "image/png", data: Buffer.from([137, 80, 78, 71, 3, 3, 3, 3]).toString("base64") }

  const id = store.createThread({ project: "/repo", agent: "codex" })
  store.upsertItemById(id, { type: "user", id: "u1", text: "with image", images: [itemImg] })
  store.setQueue("tab:1", [{ id: "q1", text: "queued", images: [queueImg] }], false)
  store.moveQueue("tab:1", "tab:2")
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

describe("a blob sweep reads the items in slices", () => {
  const image = (n: number): ImageAttachment => ({ mediaType: "image/png", data: Buffer.from([137, 80, 78, 71, n >> 8, n & 255]).toString("base64") })
  const idOf = (img: ImageAttachment) => new BlobStore(() => tempFolder("ids")).put(img).id
  const fill = (store: LoopStore, id: string, from: number, count: number) => {
    for (let i = from; i < from + count; i++) store.upsertItemById(id, { type: "text", id: `fill-${i}`, text: 'Says "blobs"', done: true })
  }
  /** Items that take several slices. The first message is in the first slice and the last message in the last. */
  const manySlices = () => {
    const folder = tempFolder("sweep"), path = join(folder, "comet.db"), blobs = join(folder, "blobs")
    const store = new LoopStore(path, new BlobStore(() => blobs)), id = store.createThread({ project: "/repo", agent: "codex" })
    stores.push(store)
    const files = () => readdirSync(blobs).toSorted(), age = () => { for (const name of files()) utimesSync(join(blobs, name), new Date(0), new Date(0)) }
    store.upsertItemById(id, { type: "user", id: "first", text: "First" })
    fill(store, id, 0, 250)
    store.upsertItemById(id, { type: "user", id: "last", text: "Last", images: [image(1)] })
    return { store, id, path, files, age }
  }

  test("it keeps what one read of all the items finds, and deletes the rest", async () => {
    const { store, id, files, age } = manySlices()
    store.upsertItemById(id, { type: "user", id: "first", text: "First", images: [image(2), image(3)] })
    const fork = store.createFork(id, { agent: "codex", project: "/repo", title: "Fork" })
    const task = store.createThread({ project: "/repo", agent: "claude", parentThreadId: fork, task: TASK })
    store.importItemsById(task, [{ type: "user", id: "u", text: "Imported", images: [image(4)] }])
    store.appendItemsById(task, [{ type: "user", id: "v", text: "Appended", images: [image(5)] }], 1)
    const gone = store.createThread({ project: "/repo", agent: "codex" })
    store.upsertItemById(gone, { type: "user", id: "u", text: "Deleted", images: [image(6)] })
    store.deleteById(gone)
    store.setQueue("tab", [{ id: "q", text: "Queued", images: [image(7)] }], false)
    store.moveQueue("tab", "thread")
    store.deleteById(id)
    store.blobs.externalize([image(8)])
    age()

    const whole = store.db.query<{ payload_json: string }, []>("SELECT payload_json FROM items WHERE payload_json LIKE '%\"blobs\"%'").all().flatMap((r) => store.blobs.storedItemBlobIds(JSON.parse(r.payload_json)))
    const queued = store.db.query<{ blobs_json: string }, []>("SELECT blobs_json FROM queue").all().flatMap((r) => (JSON.parse(r.blobs_json) as { id: string }[]).map((ref) => ref.id))
    await store.sweepBlobs()
    expect(files()).toEqual([...new Set([...whole, ...queued])].toSorted())
    expect(files()).toEqual([1, 2, 3, 4, 5, 7].map((n) => idOf(image(n))).toSorted())
    expect(store.getItemsById(fork)[0]).toMatchObject({ id: "first", images: [image(2), image(3)] })
  })

  test("other work runs between the slices", async () => {
    const { store } = manySlices(), query = store.db.query.bind(store.db)
    let slices = 0, inOneGo = 0, most = 0, sweeping = true
    const spy = spyOn(store.db, "query").mockImplementation(((sql: string) => {
      if (sql.includes("payload_json LIKE")) { slices++; most = Math.max(most, ++inOneGo) }
      return query(sql)
    }) as typeof store.db.query)
    const work = () => { inOneGo = 0; if (sweeping) setImmediate(work) }
    setImmediate(work)
    await store.sweepBlobs()
    sweeping = false
    spy.mockRestore()
    expect(slices).toBeGreaterThan(5)
    // On a slow machine the pause of a slice can be over before other work gets its turn, so two may run in one go.
    expect(most).toBeLessThan(slices / 2)
  })

  test("it keeps an old image that a message in a slice already read gets while it runs", async () => {
    const { store, id, files, age } = manySlices()
    store.blobs.externalize([image(9)])
    age()
    const sweep = store.sweepBlobs()
    store.upsertItemById(id, { type: "user", id: "first", text: "First", images: [image(9)] })
    expect(await sweep).toBe(0)
    expect(files()).toContain(idOf(image(9)))
  })

  test("it keeps the image of a thread forked and then deleted while it runs", async () => {
    const { store, id, age } = manySlices()
    age()
    const sweep = store.sweepBlobs(), fork = store.createFork(id, { agent: "codex", project: "/repo", title: "Fork" })
    store.deleteById(id)
    expect(await sweep).toBe(0)
    expect(store.getItemsById(fork).at(-1)).toMatchObject({ images: [image(1)] })
  })

  test("it keeps the images of messages that an older Comet sends from the queue, or puts back in it, while it runs", async () => {
    const { store, id, path, files, age } = manySlices()
    store.setQueue("thread", [{ id: "q", text: "Queued", images: [image(10)] }], false)
    age()
    const sweep = store.sweepBlobs(), other = new Database(path)
    other.query("UPDATE items SET payload_json = json_set(payload_json, '$.blobs', json((SELECT blobs_json FROM queue))) WHERE thread_id = ? AND id = 'first'").run(id)
    other.query("UPDATE queue SET blobs_json = (SELECT payload_json -> 'blobs' FROM items WHERE thread_id = ? AND id = 'last')").run(id)
    other.exec("DELETE FROM items WHERE id = 'last'")
    other.close()
    expect(await sweep).toBe(0)
    expect(files()).toEqual([image(1), image(10)].map(idOf).toSorted())
  })

  test("it keeps an old image that an older Comet adds in a new message after the last slice", async () => {
    const { store, id, path, files, age } = manySlices()
    const [ref] = store.blobs.externalize([image(12)])
    age()
    const newest = store.db.query<{ last: number }, []>("SELECT MAX(rowid) AS last FROM items").get()!.last, query = store.db.query.bind(store.db)
    let added = false
    const spy = spyOn(store.db, "query").mockImplementation(((sql: string) => {
      const statement = query(sql)
      if (!sql.includes("payload_json LIKE")) return statement
      return { all: (...args: [number, number]) => {
        const rows = statement.all(...args) as { rowid: number }[]
        if (!added && rows.at(-1)?.rowid === newest) {
          added = true
          queueMicrotask(() => {
            const other = new Database(path)
            other.query("INSERT INTO items (thread_id, seq, id, kind, payload_json) VALUES (?, 999, 'late', 'user', ?)").run(id, JSON.stringify({ type: "user", id: "late", text: "Late", blobs: [ref] }))
            other.close()
          })
        }
        return rows
      } }
    }) as typeof store.db.query)
    const deleted = await store.sweepBlobs()
    spy.mockRestore()
    expect(added).toBe(true)
    expect(deleted).toBe(0)
    expect(files()).toContain(ref!.id)
  })

  test("rows deleted earlier cost it no slices", async () => {
    const { store, id, files, age } = manySlices()
    store.db.exec("UPDATE items SET rowid = rowid + 1000000 WHERE id = 'last'")
    store.blobs.externalize([image(13)])
    age()
    const spy = spyOn(store.db, "query")
    expect(await store.sweepBlobs()).toBe(1)
    const slices = spy.mock.calls.filter(([sql]) => sql.includes("payload_json LIKE")).length
    spy.mockRestore()
    expect(slices).toBeLessThan(15)
    expect(files()).toEqual([idOf(image(1))])
    expect(store.getItemsById(id).at(-1)).toMatchObject({ images: [image(1)] })
  })

  test("it deletes nothing if the store closes before it has read every item", async () => {
    const { store, files, age } = manySlices()
    store.blobs.externalize([image(11)])
    age()
    const sweep = store.sweepBlobs()
    store.close()
    expect(await sweep).toBe(0)
    expect(files()).toHaveLength(2)
  })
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
  const done: StoredTask = { ...TASK, run: 2 }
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

test("listTasks lists newest first, and one row owns each task when they move", () => {
  const store = openStore(":memory:")
  const thread = (id: string, extra: object = {}) => store.createThread({ id, project: "/repo", agent: "claude", ...extra })
  const task = (id: string, parentThreadId: string, updatedAt: number) => thread(id, { parentThreadId, task: TASK, updatedAt })
  const tasks = (id: string) => store.listTasks(id).map((t) => t.id)
  thread("first")
  task("t1", "first", 20)
  task("t2", "first", 10)
  task("nested", "t1", 40)
  thread("second", { handoff: { from: "first" } })
  thread("fork", { forkedFrom: "second", handoff: { from: "first" } })
  expect([tasks("first"), tasks("second"), tasks("fork")]).toEqual([["t1", "t2"], [], []])

  store.moveTasks("first", "second")
  task("t3", "second", 30)
  expect([tasks("first"), tasks("second"), tasks("t1")]).toEqual([[], ["t3", "t1", "t2"], ["nested"]])
  expect(store.tasksUnder("first")).toEqual([])
  store.deleteById("first")
  expect(tasks("second")).toEqual(["t3", "t1", "t2"])

  thread("third")
  store.moveTasks("second", "third", { earlier: true })
  expect([tasks("second"), tasks("third")]).toEqual([["t3"], ["t1", "t2"]])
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

const savedRun = (run: number, more: Partial<StoredTaskResult> = {}): StoredTaskResult => ({ run, status: "completed", summary: `Run ${run}.`, at: run, ...more })
const runCount = (store: LoopStore) => store.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM task_runs").get()!.n

test("keeps every run of a task as it was saved, and marks one as delivered", () => {
  const store = openStore(":memory:"), id = store.createThread({ project: "/repo", task: TASK }), other = store.createThread({ project: "/repo", task: TASK })
  const runs = Array.from({ length: 15 }, (_, at) => savedRun(at + 1))
  runs[2] = savedRun(3, { output: null })
  runs[3] = savedRun(4, { output: { count: 0 }, status: "cancelled", stoppedBy: "user" })
  for (const run of runs.toReversed()) store.saveTaskRun(id, run)
  store.saveTaskRun(other, savedRun(1))
  expect(store.listTaskRuns(id)).toEqual(runs)
  for (const run of runs) expect(store.getTaskRun(id, run.run)).toEqual(run)
  expect(store.getTaskRun(id, 16)).toBeUndefined()

  store.markTaskRunDelivered(id, 1)
  expect(store.getTaskRun(id, 1)).toEqual({ ...runs[0]!, delivered: true })
  expect([store.getTaskRun(id, 2), store.getTaskRun(other, 1)]).toEqual([runs[1]!, savedRun(1)])
  store.markTaskRunDelivered(id, 1, false)
  expect(store.getTaskRun(id, 1)).toEqual(runs[0]!)
  store.saveTaskRun(id, savedRun(1, { summary: "Again.", delivered: true }))
  expect(store.getTaskRun(id, 1)).toEqual(savedRun(1, { summary: "Again.", delivered: true }))
})

test("reads the latest run and the undelivered runs of several tasks at once", () => {
  const store = openStore(":memory:"), [a, b, none, left] = ["a", "b", "none", "left"].map((id) => store.createThread({ id, project: "/repo", task: TASK })) as [string, string, string, string]
  for (const run of [savedRun(1), savedRun(2, { status: "failed" }), savedRun(10, { delivered: true, output: [1] })]) store.saveTaskRun(a, run)
  store.saveTaskRun(b, savedRun(1, { delivered: true }))
  store.saveTaskRun(left, savedRun(1))
  expect(store.latestTaskRuns([a, b, none])).toEqual(new Map([[a, savedRun(10, { delivered: true, output: [1] })], [b, savedRun(1, { delivered: true })]]))
  expect(store.undeliveredTaskRuns([a, b, none])).toEqual(new Map([[a, [{ run: 1, status: "completed" }, { run: 2, status: "failed" }]]]))
  expect([store.latestTaskRuns([]), store.undeliveredTaskRuns([])]).toEqual([new Map(), new Map()])
})

test("a deleted task leaves no runs, whether its row goes or stays as a tombstone, and takes no new one", () => {
  const store = openStore(":memory:")
  const soft = store.createThread({ project: "/repo", agent: "codex", nativeSessionId: "c", task: TASK }), hard = store.createThread({ project: "/repo", agent: "codex", task: TASK })
  for (const id of [soft, hard]) store.saveTaskRun(id, savedRun(1))
  for (const id of [soft, hard]) store.deleteById(id)
  expect(store.isDeleted("codex", "c")).toBe(true)
  expect(runCount(store)).toBe(0)
  for (const id of [soft, hard]) store.saveTaskRun(id, savedRun(2))
  expect(runCount(store)).toBe(0)
})

test("a version 4 database moves the results out of the task's row, also after an older Comet wrote to it again", () => {
  const dbPath = join(tempFolder("v4-db"), "comet.db"), first = new LoopStore(dbPath)
  const id = first.createThread({ id: "t", project: "/repo", task: TASK, updatedAt: 5 }), plain = first.createThread({ id: "p", project: "/repo", task: TASK })
  const asOlder = (store: LoopStore, task: object) => {
    store.db.query("UPDATE threads SET task_json = ? WHERE id = ?").run(JSON.stringify(task), id)
    store.db.exec("UPDATE meta SET value = '4' WHERE key = 'schema_version'")
  }
  first.db.exec("DROP TABLE task_runs; UPDATE threads SET task_json = '{\"result\":' WHERE id = 'p'")
  asOlder(first, { ...TASK, run: 3, earlier: [savedRun(1, { output: null }), savedRun(2, { delivered: true })], result: savedRun(3, { status: "cancelled", stoppedBy: "user" }) })
  first.close()

  const upgraded = new LoopStore(dbPath)
  expect(upgraded.getThreadById(id)).toMatchObject({ task: { ...TASK, run: 3 }, updatedAt: 5 })
  expect(upgraded.getThreadById(id)!.task).toEqual({ ...TASK, run: 3 })
  expect(upgraded.getThreadById(plain)).toBeDefined()
  const moved = [savedRun(1, { output: null }), savedRun(2, { delivered: true }), savedRun(3, { status: "cancelled", stoppedBy: "user" })]
  expect(upgraded.listTaskRuns(id)).toEqual(moved)
  upgraded.markTaskRunDelivered(id, 3)
  asOlder(upgraded, { ...TASK, run: 4, earlier: [savedRun(3, { summary: "Stale." })], result: savedRun(4) })
  upgraded.close()

  const again = openStore(dbPath)
  expect(again.listTaskRuns(id)).toEqual([...moved.slice(0, 2), { ...moved[2]!, delivered: true }, savedRun(4)])
  expect(again.getThreadById(id)!.task).toEqual({ ...TASK, run: 4 })
})

test("itemsNewestFirst reads a thread backwards, and hydrates only what its reader takes", () => {
  const store = openStore(":memory:"), id = store.createThread({ project: "/repo" })
  for (let at = 1; at <= 5; at++) store.upsertItemById(id, { type: "user", id: `u${at}`, text: `${at}` })
  store.removeItemsById(id, ["u4"])
  const read = (before?: number) => [...store.itemsNewestFirst(id, before)].map(({ position, item }) => [position, item.id])
  expect(read()).toEqual([[5, "u5"], [3, "u3"], [2, "u2"], [1, "u1"]])
  expect(read(3)).toEqual([[2, "u2"], [1, "u1"]])
  expect(read(1)).toEqual([])
  const hydrate = spyOn(store.blobs, "hydrateItem")
  for (const { item } of store.itemsNewestFirst(id)) if (item.id === "u3") break
  expect(hydrate).toHaveBeenCalledTimes(2)
  hydrate.mockRestore()
  store.close()
  expect(read()).toEqual([])
})

test("finds the threads of many native sessions at once, and the sessions of every live task", () => {
  const store = openStore(":memory:")
  const parent = store.createThread({ project: "/repo", agent: "claude", nativeSessionId: "s1" })
  const codex = store.createThread({ project: "/repo", agent: "codex", nativeSessionId: "s1" })
  const task = store.createThread({ project: "/repo", agent: "codex", nativeSessionId: "t1", parentThreadId: parent, task: TASK })
  store.createThread({ project: "/repo", agent: "codex", parentThreadId: parent, task: TASK })
  const gone = store.createThread({ project: "/repo", agent: "codex", nativeSessionId: "t2", parentThreadId: task, task: TASK })
  expect(store.taskNativeRefs()).toEqual(new Set([threadKey("codex", "t1"), threadKey("codex", "t2")]))
  store.deleteById(gone)
  expect(store.taskNativeRefs()).toEqual(new Set([threadKey("codex", "t1")]))

  const refs = Array.from({ length: 40_000 }, (_, at) => ({ agent: "claude" as const, nativeSessionId: `none-${at}` }))
  const found = store.findByNatives([...refs, { agent: "claude", nativeSessionId: "s1" }, { agent: "codex", nativeSessionId: "s1" }, { agent: "claude", nativeSessionId: "t1" }, { agent: "codex", nativeSessionId: "t2" }])
  expect(found).toEqual(new Map([[threadKey("claude", "s1"), store.getThreadById(parent)!], [threadKey("codex", "s1"), store.getThreadById(codex)!]]))
  expect(store.findByNatives([])).toEqual(new Map())
  store.close()
  expect([store.taskNativeRefs(), store.findByNatives([{ agent: "claude", nativeSessionId: "s1" }])]).toEqual([new Set(), new Map()] as never)
})

test("a version 5 database gains queue.client_id, and survives an older Comet resetting schema_version to 5", () => {
  const dbPath = join(tempFolder("v5-db"), "comet.db")
  const fresh = new LoopStore(dbPath)
  fresh.db.exec("ALTER TABLE queue DROP COLUMN client_id; UPDATE meta SET value = '5' WHERE key = 'schema_version'")
  fresh.close()

  const upgraded = new LoopStore(dbPath)
  upgraded.setQueue("thr-1", [{ id: "q1", text: "Tracked", clientId: "cid-1" }, { id: "q2", text: "Plain" }], false)
  upgraded.close()

  const downgraded = new LoopStore(dbPath)
  expect(downgraded.getQueue("thr-1").messages).toEqual([{ id: "q1", text: "Tracked", clientId: "cid-1" }, { id: "q2", text: "Plain" }])
  downgraded.db.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'")
  downgraded.close()

  expect(openStore(dbPath).getQueue("thr-1").messages).toEqual([{ id: "q1", text: "Tracked", clientId: "cid-1" }, { id: "q2", text: "Plain" }])
})

test("a version 6 database dates each task's latest run by the message that began it, else by its end, else by the task's row", () => {
  const dbPath = join(tempFolder("v6-db"), "comet.db"), old = new LoopStore(dbPath)
  const task = (id: string, run: number, updatedAt = 1) => old.createThread({ id, project: "/repo", task: { ...TASK, run }, updatedAt })
  const asked = (id: string, message: string, at?: number) => old.upsertItemById(id, { type: "user", id: message, text: message, ...(at ? { at } : {}) })
  task("twice", 2); task("undated", 1); task("cut", 1, 70)
  for (const [message, at] of [["first", 10], ["second", 30], ["steer", 35]] as const) asked("twice", message, at)
  for (const run of [savedRun(1, { at: 20 }), savedRun(2, { at: 40 })]) old.saveTaskRun("twice", run)
  asked("undated", "hi"); old.saveTaskRun("undated", savedRun(1, { at: 50 }))
  old.createThread({ id: "broken", project: "/repo", task: TASK })
  old.db.exec("UPDATE threads SET task_json = json_remove(task_json, '$.startedAt'); UPDATE threads SET task_json = '{' WHERE id = 'broken'; UPDATE meta SET value = '6' WHERE key = 'schema_version'")
  old.close()

  const upgraded = openStore(dbPath)
  expect(["twice", "undated", "cut"].map((id) => upgraded.getThreadById(id)!.task!.startedAt)).toEqual([30, 50, 70])
  expect(upgraded.getThreadById("twice")!.task).toEqual({ ...TASK, run: 2, startedAt: 30 })
  expect(upgraded.getThreadById("broken")!.task).toBeUndefined()
})

test("reads how the latest run of each task ended, with only the start of its summary, and how often the task used a tool", () => {
  const store = openStore(":memory:"), [done, runs, none] = [2, 2, 1].map((run) => store.createThread({ project: "/repo", task: { ...TASK, run } })) as [string, string, string]
  for (const id of [done, runs]) store.saveTaskRun(id, savedRun(1))
  store.saveTaskRun(done, savedRun(2, { status: "failed", summary: `\n ${"a".repeat(500)}`, output: [1] }))
  store.upsertItemById(runs, { type: "text", id: "t", text: "Early", done: true })
  for (const id of ["x1", "x2"]) store.upsertItemById(runs, { type: "tool", id, name: "Read", summary: "a.ts", kind: "read", label: "Read a.ts" })
  const open = { status: null, summary: null, at: null }
  expect(store.taskWork([done, runs, none])).toEqual(new Map([[done, { status: "failed", summary: "a".repeat(200), at: 2, toolUses: 0 }], [runs, { ...open, toolUses: 2 }], [none, { ...open, toolUses: 0 }]] as const))
  expect(store.taskWork([])).toEqual(new Map())
})

test("appends what the agent's own CLI wrote after what a thread has, in its order, and keeps everything else", () => {
  const store = openStore(), id = store.createThread({ project: "/work/app", agent: "claude", nativeSessionId: "s1", title: "Mine", updatedAt: 5_000 })
  const recorder = store.recorder("claude", "/work/app", { threadId: id, settings: { agent: "claude", model: "default", permissionMode: "default" }, onSessionId: () => {} })!
  recorder.bind("s1")
  const live = (item: ThreadItem) => recorder.take({ kind: "item", item })
  live({ type: "user", id: "u1", text: "Fix it" }); live({ type: "result", id: "r1", durationMs: 1, isError: false })
  recorder.take({ kind: "status", busy: false })
  live({ type: "user", id: "self-started:1", text: "A command ended.", selfStarted: true }); live({ type: "text", id: "t1", text: "Noted.", done: true })
  store.saveTurnChangesById(id, "/work/app", "u1", [{ path: "a.ts", status: "modified", additions: 1, deletions: 0 }], 1, "r1")
  store.updateThreadById(id, { branch: "side", updatedAt: 5_000 })
  expect(["u1", "self-started:1"].map((user) => store.importedFrom(id, user))).toEqual([false, false])

  const cut: ThreadItem[] = [{ type: "user", id: "n1", text: "<comet-context>\nx\n</comet-context>\n\nFrom outside", images: [PNG] }, { type: "result", id: "result:n1", durationMs: 1, isError: false }]
  store.appendItemsById(id, cut, 4_000)
  expect(store.importedFrom(id, "n1")).toBe(true)
  expect(store.getThreadById(id)).toMatchObject({ title: "Mine", branch: "side", updatedAt: 5_000 })
  store.appendItemsById(id, [cut[0]!, { type: "text", id: "n1:0", text: "Done.", done: true }, { ...cut[1]!, durationMs: 9 } as ThreadItem], 6_000)
  expect(store.getItemsById(id).map((item) => item.id)).toEqual(["u1", "r1", "self-started:1", "t1", "n1", "n1:0", "result:n1"])
  expect(store.getItemsById(id).find((item) => item.id === "n1")).toEqual({ type: "user", id: "n1", text: "From outside", images: [PNG] })
  expect(store.getThreadById(id)!.updatedAt).toBe(6_000)
  expect(store.getTurnChangesById(id).byMessage).toHaveProperty("u1")

  live({ type: "user", id: "u2", text: "Go on" })
  expect(["n1", "u2"].map((user) => store.importedFrom(id, user))).toEqual([false, false])
})

test("tells one state of a thread's items from the next, whatever happens to its row, and when the newest of them was", () => {
  const store = openStore(), id = store.createThread({ project: "/work/app" }), say = (n: number, at?: number) => store.upsertItemById(id, { type: "text", id: `t${n}`, text: "Done.", done: true, ...(at ? { at } : {}) })
  expect(store.lastItemAt(id)).toBeUndefined()
  say(1, 1_000)
  const one = store.itemsVersion(id)
  say(2, 2_000)
  store.upsertItemById(id, { type: "result", id: "r", durationMs: 1, isError: false })
  const three = store.itemsVersion(id)
  expect(three).not.toBe(one)
  expect(store.lastItemAt(id)).toBe(2_000)
  store.updateThreadById(id, { title: "Renamed" })
  expect(store.itemsVersion(id)).toBe(three)

  store.truncateFromById(id, "t2")
  // As many items as before the cut, but not the same ones.
  say(3); say(4)
  expect(store.itemsVersion(id)).not.toBe(three)
  expect(store.lastItemAt(id)).toBe(1_000)
})
