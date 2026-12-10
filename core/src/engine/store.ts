import type { AgentId, ChangedFile, ContextReading, ImageAttachment, ThreadEvent, ThreadItem } from "@comet/protocol"
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { cometHome } from "../platform/data-files"
import { firstLine } from "../platform/text"
import { BlobStore, type BlobRef, type StoredThreadItem } from "./blobs"
import type { DriverSessionConfig, ListedThread, SessionMirror, ThreadMirror } from "./driver"
import { unwrapUserItem } from "./prompt-wrappers"
import { thoughtLine } from "./steps"

export const loopDbPath = () => join(cometHome(), "comet.db")

export interface StoredQueueMessage {
  readonly id: string
  readonly text: string
  readonly images?: readonly ImageAttachment[]
  readonly newWorktree?: boolean
}

export type ReplayReason = "fork" | "rewind"

export interface StoredRewind {
  readonly at: string
  readonly from: string
}

export interface StoredHandoff {
  readonly from: string
  readonly fromModel?: string
  readonly toModel?: string
  readonly rewind?: StoredRewind
}

export interface MirroredThreadMeta {
  readonly id: string
  readonly driver?: AgentId
  readonly nativeSessionId?: string
  readonly project: string
  readonly originProject: string
  readonly title: string
  readonly branch?: string
  readonly pluginKey?: string
  readonly forkedFrom?: string
  readonly handoff?: StoredHandoff
  readonly handoffFrom?: string
  readonly rewind?: StoredRewind
  readonly movedAtMsgId?: string
  readonly threadStartSha?: string
  readonly turnFromSha?: string
  readonly turnToSha?: string
  readonly context?: ContextReading
  readonly replayReason?: ReplayReason
  readonly updatedAt: number
}

export interface CreateThreadOptions {
  readonly id?: string
  readonly project: string
  readonly originProject?: string
  readonly driver?: AgentId
  readonly nativeSessionId?: string
  readonly title?: string
  readonly branch?: string
  readonly pluginKey?: string
  readonly forkedFrom?: string
  readonly handoff?: StoredHandoff
  readonly rewind?: StoredRewind
  readonly movedAtMsgId?: string
  readonly threadStart?: string
  readonly turnFrom?: string
  readonly turnTo?: string
  readonly context?: ContextReading
  readonly replayReason?: ReplayReason
  readonly updatedAt?: number
}

export interface UpdateThreadPatch {
  readonly project?: string
  readonly originProject?: string
  readonly driver?: AgentId | null
  readonly nativeSessionId?: string | null
  readonly title?: string
  readonly branch?: string | null
  readonly pluginKey?: string | null
  readonly forkedFrom?: string | null
  readonly handoff?: StoredHandoff | null
  readonly rewind?: StoredRewind | null
  readonly movedAtMsgId?: string | null
  readonly threadStart?: string | null
  readonly turnFrom?: string | null
  readonly turnTo?: string | null
  readonly context?: ContextReading | null
  readonly replayReason?: ReplayReason | null
  readonly updatedAt?: number
}

interface ThreadRow {
  readonly id: string
  readonly project: string
  readonly origin_project: string
  readonly driver: string | null
  readonly native_session_id: string | null
  readonly title: string
  readonly branch: string | null
  readonly plugin_key: string | null
  readonly forked_from: string | null
  readonly handoff_from: string | null
  readonly handoff_json: string | null
  readonly rewind_json: string | null
  readonly moved_at_msg_id: string | null
  readonly thread_start_sha: string | null
  readonly turn_from_sha: string | null
  readonly turn_to_sha: string | null
  readonly context_json: string | null
  readonly replay_reason: string | null
  readonly updated_at: number
}

const UNSAVED: ReadonlySet<ThreadItem["type"]> = new Set(["permission", "question"])

export const newThreadId = () => `thr_${crypto.randomUUID()}`

export const threadKey = (driver: AgentId, sessionId: string) => `${driver}\n${sessionId}`

function parseJson<T>(raw: string | null): T | undefined {
  if (!raw) return undefined
  try {
    return JSON.parse(raw) as T
  } catch {
    return undefined
  }
}

function mapThreadRow(row: ThreadRow): MirroredThreadMeta {
  const context = parseJson<ContextReading>(row.context_json)
  const handoff = parseJson<StoredHandoff>(row.handoff_json) ?? (row.handoff_from ? { from: row.handoff_from } : undefined)
  const rewind = parseJson<StoredRewind>(row.rewind_json)
  const replayReason = row.replay_reason === "fork" || row.replay_reason === "rewind" ? row.replay_reason : undefined
  const handoffFrom = handoff?.from ?? row.handoff_from ?? undefined
  return {
    id: row.id,
    ...(row.driver ? { driver: row.driver as AgentId } : {}),
    ...(row.native_session_id ? { nativeSessionId: row.native_session_id } : {}),
    project: row.project,
    originProject: row.origin_project,
    title: row.title,
    ...(row.branch ? { branch: row.branch } : {}),
    ...(row.plugin_key ? { pluginKey: row.plugin_key } : {}),
    ...(row.forked_from ? { forkedFrom: row.forked_from } : {}),
    ...(handoff ? { handoff } : {}),
    ...(handoffFrom ? { handoffFrom } : {}),
    ...(rewind ? { rewind } : {}),
    ...(row.moved_at_msg_id ? { movedAtMsgId: row.moved_at_msg_id } : {}),
    ...(row.thread_start_sha ? { threadStartSha: row.thread_start_sha } : {}),
    ...(row.turn_from_sha ? { turnFromSha: row.turn_from_sha } : {}),
    ...(row.turn_to_sha ? { turnToSha: row.turn_to_sha } : {}),
    ...(context ? { context } : {}),
    ...(replayReason ? { replayReason } : {}),
    updatedAt: row.updated_at,
  }
}

/**
 * Canonical SQLite mirror (`~/.comet/comet.db`) of Comet threads, items, per-turn changes,
 * checkpoints, and queued messages across all drivers. Images are stored as `BlobRef`s in `~/.comet/blobs/`.
 */
export class LoopStore implements ThreadMirror {
  readonly db: Database
  private closed = false
  /** Reusable transaction wrapper to avoid per-call `db.transaction()` allocation overhead. */
  private readonly writeItemTx: (threadId: string, item: ThreadItem, turnId?: string) => void

  constructor(
    path: string = loopDbPath(),
    readonly blobs: BlobStore = new BlobStore(),
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
    this.db = new Database(path, { create: true })
    this.writeItemTx = this.db.transaction((threadId: string, item: ThreadItem, turnId?: string) => this.writeItemRow(threadId, item, turnId))
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -16000;
      PRAGMA mmap_size = 67108864;
    `)
    const hasMeta = this.db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get()
    const version = hasMeta
      ? Number(this.db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value ?? "0")
      : 0
    const hasAllIndexes =
      version === 2 &&
      this.db
        .query<{ c: number }, []>(
          "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'index' AND name IN ('idx_keyed_threads_thread_id', 'idx_threads_driver_native_deleted', 'idx_blob_refs_blob_id')",
        )
        .get()?.c === 3
    if (hasAllIndexes) {
      this.db.exec("PRAGMA foreign_keys = ON;")
      return
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
    const hasThreads = this.db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'threads'").get()
    if (hasThreads && version < 2) {
      this.migrateV1ToV2()
    }
    this.db.exec(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL DEFAULT '',
        origin_project TEXT NOT NULL DEFAULT '',
        driver TEXT,
        native_session_id TEXT,
        title TEXT NOT NULL DEFAULT '',
        branch TEXT,
        plugin_key TEXT,
        forked_from TEXT,
        handoff_from TEXT,
        handoff_json TEXT,
        rewind_json TEXT,
        moved_at_msg_id TEXT,
        thread_start_sha TEXT,
        turn_from_sha TEXT,
        turn_to_sha TEXT,
        context_json TEXT,
        replay_reason TEXT,
        updated_at INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS items (
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        id TEXT NOT NULL,
        turn_id TEXT,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (thread_id, id)
      );

      CREATE TABLE IF NOT EXISTS turn_changes (
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL,
        result_id TEXT,
        project TEXT NOT NULL,
        ended_at INTEGER NOT NULL,
        files_json TEXT NOT NULL,
        PRIMARY KEY (thread_id, message_id)
      );

      CREATE TABLE IF NOT EXISTS turn_checkpoints (
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL,
        project TEXT NOT NULL,
        pre_sha TEXT NOT NULL,
        post_sha TEXT,
        PRIMARY KEY (thread_id, message_id)
      );

      CREATE TABLE IF NOT EXISTS queue (
        owner_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        id TEXT NOT NULL,
        text TEXT NOT NULL,
        blobs_json TEXT NOT NULL DEFAULT '[]',
        new_worktree INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (owner_id, id)
      );

      CREATE TABLE IF NOT EXISTS queue_state (
        owner_id TEXT PRIMARY KEY,
        held INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS blob_refs (
        owner_id TEXT NOT NULL,
        blob_id TEXT NOT NULL,
        PRIMARY KEY (owner_id, blob_id)
      );

      CREATE TABLE IF NOT EXISTS keyed_threads (
        project TEXT NOT NULL,
        plugin_key TEXT NOT NULL,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        PRIMARY KEY (project, plugin_key)
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_driver_native
        ON threads(driver, native_session_id)
        WHERE driver IS NOT NULL AND native_session_id IS NOT NULL AND deleted = 0;
      CREATE INDEX IF NOT EXISTS idx_threads_driver_native_deleted
        ON threads(driver, native_session_id)
        WHERE driver IS NOT NULL AND native_session_id IS NOT NULL AND deleted = 1;
      CREATE INDEX IF NOT EXISTS idx_threads_project_updated ON threads(project, deleted, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_threads_origin_updated ON threads(origin_project, deleted, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_threads_driver_project ON threads(driver, project, deleted, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_threads_plugin_key ON threads(project, plugin_key) WHERE plugin_key IS NOT NULL AND deleted = 0;
      CREATE INDEX IF NOT EXISTS idx_items_thread_seq ON items(thread_id, seq);
      CREATE INDEX IF NOT EXISTS idx_turn_changes_project_ended ON turn_changes(project, ended_at);
      CREATE INDEX IF NOT EXISTS idx_turn_checkpoints_project ON turn_checkpoints(project);
      CREATE INDEX IF NOT EXISTS idx_queue_owner_seq ON queue(owner_id, seq);
      CREATE INDEX IF NOT EXISTS idx_keyed_threads_thread_id ON keyed_threads(thread_id);
      CREATE INDEX IF NOT EXISTS idx_blob_refs_blob_id ON blob_refs(blob_id);
    `)
    this.db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '2')").run()
  }

  /** Transactional schema v1 -> v2 upgrade: nullable driver/native_session_id + plugin_key, handoff_json, rewind_json. */
  private migrateV1ToV2() {
    const cols = new Set(this.db.query<{ name: string }, []>("PRAGMA table_info(threads)").all().map((c) => c.name))
    const replayExpr = cols.has("replay_reason") ? "replay_reason" : "NULL"
    const pluginKeyExpr = cols.has("plugin_key") ? "plugin_key" : "NULL"
    const handoffJsonExpr = cols.has("handoff_json")
      ? "handoff_json"
      : "CASE WHEN handoff_from IS NOT NULL AND handoff_from != '' THEN json_object('from', handoff_from) ELSE NULL END"
    const rewindJsonExpr = cols.has("rewind_json") ? "rewind_json" : "NULL"
    this.db.exec("PRAGMA foreign_keys = OFF;")
    try {
      this.db.transaction(() => {
        this.db.exec(`
          ALTER TABLE threads RENAME TO threads_v1;
          CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            project TEXT NOT NULL DEFAULT '',
            origin_project TEXT NOT NULL DEFAULT '',
            driver TEXT,
            native_session_id TEXT,
            title TEXT NOT NULL DEFAULT '',
            branch TEXT,
            plugin_key TEXT,
            forked_from TEXT,
            handoff_from TEXT,
            handoff_json TEXT,
            rewind_json TEXT,
            moved_at_msg_id TEXT,
            thread_start_sha TEXT,
            turn_from_sha TEXT,
            turn_to_sha TEXT,
            context_json TEXT,
            replay_reason TEXT,
            updated_at INTEGER NOT NULL,
            deleted INTEGER NOT NULL DEFAULT 0
          );
          INSERT INTO threads (
            id, project, origin_project, driver, native_session_id, title, branch,
            plugin_key, forked_from, handoff_from, handoff_json, rewind_json,
            moved_at_msg_id, thread_start_sha, turn_from_sha, turn_to_sha,
            context_json, replay_reason, updated_at, deleted
          )
          SELECT
            id, project, origin_project, driver, native_session_id, title, branch,
            ${pluginKeyExpr}, forked_from, handoff_from, ${handoffJsonExpr}, ${rewindJsonExpr},
            moved_at_msg_id, thread_start_sha, turn_from_sha, turn_to_sha,
            context_json, ${replayExpr}, updated_at, deleted
          FROM threads_v1;
          DROP TABLE threads_v1;
          INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '2');
        `)
      })()
    } finally {
      this.db.exec("PRAGMA foreign_keys = ON;")
    }
  }

  private assertOpen() {
    if (this.closed) throw new Error("LoopStore is closed.")
  }

  get isClosed(): boolean {
    return this.closed
  }

  private resolveThreadId(driver: AgentId, idOrNative: string): string {
    return this.resolveThread(driver, idOrNative)?.id ?? threadKey(driver, idOrNative)
  }

  /** Creates a new first-class Comet thread row with an immutable `threadId`. */
  createThread(opts: CreateThreadOptions): string {
    this.assertOpen()
    const id = opts.id ?? newThreadId()
    const now = opts.updatedAt ?? Date.now()
    const origin = opts.originProject ?? opts.project
    const handoffFrom = opts.handoff?.from ?? null
    this.db.transaction(() => {
      if (opts.driver && opts.nativeSessionId) {
        this.db.query("DELETE FROM threads WHERE driver = ? AND native_session_id = ? AND deleted = 1 AND id != ?").run(opts.driver, opts.nativeSessionId, id)
        this.db.query("UPDATE threads SET native_session_id = NULL WHERE driver = ? AND native_session_id = ? AND deleted = 0 AND id != ?").run(opts.driver, opts.nativeSessionId, id)
      }
      this.db
        .query(
          `INSERT INTO threads (
             id, project, origin_project, driver, native_session_id, title, branch,
             plugin_key, forked_from, handoff_from, handoff_json, rewind_json,
             moved_at_msg_id, thread_start_sha, turn_from_sha, turn_to_sha,
             context_json, replay_reason, updated_at, deleted
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        )
        .run(
          id,
          opts.project,
          origin,
          opts.driver ?? null,
          opts.nativeSessionId ?? null,
          opts.title ?? "",
          opts.branch ?? null,
          opts.pluginKey ?? null,
          opts.forkedFrom ?? null,
          handoffFrom,
          opts.handoff ? JSON.stringify(opts.handoff) : null,
          opts.rewind ? JSON.stringify(opts.rewind) : null,
          opts.movedAtMsgId ?? null,
          opts.threadStart ?? null,
          opts.turnFrom ?? null,
          opts.turnTo ?? null,
          opts.context ? JSON.stringify(opts.context) : null,
          opts.replayReason ?? null,
          now,
        )
    })()
    return id
  }

  getThreadById(threadId: string): MirroredThreadMeta | undefined {
    if (this.closed) return undefined
    const row = this.db.query<ThreadRow, [string]>("SELECT * FROM threads WHERE id = ? AND deleted = 0").get(threadId)
    return row ? mapThreadRow(row) : undefined
  }

  findByNative(driver: AgentId, nativeSessionId: string): MirroredThreadMeta | undefined {
    if (this.closed) return undefined
    const row = this.db
      .query<ThreadRow, [string, string]>("SELECT * FROM threads WHERE driver = ? AND native_session_id = ? AND deleted = 0")
      .get(driver, nativeSessionId)
    return row ? mapThreadRow(row) : undefined
  }

  /** Resolves a thread by its immutable Comet `threadId` first, then by `(driver, native_session_id)`. */
  resolveThread(driver: AgentId, idOrNative: string): MirroredThreadMeta | undefined {
    if (this.closed) return undefined
    return this.getThreadById(idOrNative) ?? this.findByNative(driver, idOrNative)
  }

  /** Finds an existing thread by `(driver, nativeSessionId)` or creates a new immutable `thr_<uuid>` row. */
  ensureByNative(
    driver: AgentId,
    nativeSessionId: string,
    project: string,
    extra: { readonly title?: string; readonly updatedAt?: number; readonly originProject?: string } = {},
  ): string {
    this.assertOpen()
    const existing = this.findByNative(driver, nativeSessionId)
    if (existing) {
      const now = extra.updatedAt ?? Date.now()
      const title = extra.title ?? ""
      this.db
        .query(
          `UPDATE threads SET
             project = CASE WHEN project = '' THEN ? ELSE project END,
             origin_project = CASE WHEN origin_project = '' THEN ? ELSE origin_project END,
             title = CASE WHEN title = '' AND ? != '' THEN ? ELSE title END,
             updated_at = MAX(updated_at, ?)
           WHERE id = ?`,
        )
        .run(project, extra.originProject ?? project, title, title, now, existing.id)
      return existing.id
    }
    return this.createThread({
      project,
      originProject: extra.originProject ?? project,
      driver,
      nativeSessionId,
      title: extra.title,
      updatedAt: extra.updatedAt,
    })
  }

  /** Updates mutable metadata columns on a first-class thread by `threadId` (pass `null` to explicitly clear a field). */
  updateThreadById(threadId: string, patch: UpdateThreadPatch) {
    if (this.closed) return
    const sets: string[] = []
    const params: (string | number | null)[] = []
    const set = (col: string, val: string | number | null) => {
      sets.push(`${col} = ?`)
      params.push(val)
    }
    if ("project" in patch && patch.project !== undefined) set("project", patch.project)
    if ("originProject" in patch && patch.originProject !== undefined) set("origin_project", patch.originProject)
    if ("driver" in patch) set("driver", patch.driver ?? null)
    if ("nativeSessionId" in patch) set("native_session_id", patch.nativeSessionId ?? null)
    if ("title" in patch && patch.title !== undefined) set("title", patch.title)
    if ("branch" in patch) set("branch", patch.branch ?? null)
    if ("pluginKey" in patch) set("plugin_key", patch.pluginKey ?? null)
    if ("forkedFrom" in patch) set("forked_from", patch.forkedFrom ?? null)
    if ("handoff" in patch) {
      set("handoff_json", patch.handoff ? JSON.stringify(patch.handoff) : null)
      set("handoff_from", patch.handoff?.from ?? null)
    }
    if ("rewind" in patch) set("rewind_json", patch.rewind ? JSON.stringify(patch.rewind) : null)
    if ("movedAtMsgId" in patch) set("moved_at_msg_id", patch.movedAtMsgId ?? null)
    if ("threadStart" in patch) set("thread_start_sha", patch.threadStart ?? null)
    if ("turnFrom" in patch) set("turn_from_sha", patch.turnFrom ?? null)
    if ("turnTo" in patch) set("turn_to_sha", patch.turnTo ?? null)
    if ("context" in patch) set("context_json", patch.context ? JSON.stringify(patch.context) : null)
    if ("replayReason" in patch) set("replay_reason", patch.replayReason ?? null)
    if (patch.updatedAt !== undefined) {
      set("updated_at", patch.updatedAt)
    } else if (
      "project" in patch ||
      "title" in patch ||
      "nativeSessionId" in patch ||
      "movedAtMsgId" in patch ||
      "replayReason" in patch ||
      "forkedFrom" in patch ||
      "handoff" in patch
    ) {
      set("updated_at", Date.now())
    }
    if (!sets.length) return
    // Fast path for the most frequent mid-turn single-column update (uses Bun's cached statement).
    if (sets.length === 1 && sets[0] === "context_json = ?") {
      this.db.query("UPDATE threads SET context_json = ? WHERE id = ? AND deleted = 0").run(params[0]!, threadId)
      return
    }
    params.push(threadId)
    const stmt = this.db.prepare(`UPDATE threads SET ${sets.join(", ")} WHERE id = ? AND deleted = 0`)
    try {
      stmt.run(...params)
    } finally {
      stmt.finalize()
    }
  }

  /** Binds a harness `nativeSessionId` onto an existing immutable `threadId` in place (zero table-wide ID rewriting). */
  bindNativeSession(threadId: string, driver: AgentId, nativeSessionId: string, project?: string) {
    if (this.closed) return
    const now = Date.now()
    this.db.transaction(() => {
      this.db.query("DELETE FROM threads WHERE driver = ? AND native_session_id = ? AND deleted = 1 AND id != ?").run(driver, nativeSessionId, threadId)
      this.db.query("UPDATE threads SET native_session_id = NULL WHERE driver = ? AND native_session_id = ? AND deleted = 0 AND id != ?").run(driver, nativeSessionId, threadId)
      this.db
        .query(
          `UPDATE threads SET
             driver = ?,
             native_session_id = ?,
             project = CASE WHEN project = '' AND ? != '' THEN ? ELSE project END,
             origin_project = CASE WHEN origin_project = '' AND ? != '' THEN ? ELSE origin_project END,
             replay_reason = NULL,
             updated_at = ?
           WHERE id = ? AND deleted = 0`,
        )
        .run(driver, nativeSessionId, project ?? "", project ?? "", project ?? "", project ?? "", now, threadId)
    })()
  }

  /** Lists all non-deleted threads (including unstarted/keyed drafts) for checkpoint GC and checkout checks. */
  listAllThreads(): MirroredThreadMeta[] {
    if (this.closed) return []
    return this.db.query<ThreadRow, []>("SELECT * FROM threads WHERE deleted = 0").all().map(mapThreadRow)
  }

  ensureThread(
    driver: AgentId,
    sessionId: string,
    project: string,
    extra: { readonly title?: string; readonly updatedAt?: number; readonly originProject?: string } = {},
  ): string {
    this.assertOpen()
    const existing = this.resolveThread(driver, sessionId)
    const now = extra.updatedAt ?? Date.now()
    const title = extra.title ?? ""
    const origin = extra.originProject ?? project
    if (existing) {
      this.db
        .query(
          `UPDATE threads SET
             project = CASE WHEN project = '' THEN ? ELSE project END,
             origin_project = CASE WHEN origin_project = '' THEN ? ELSE origin_project END,
             title = CASE WHEN title = '' AND ? != '' THEN ? ELSE title END,
             updated_at = MAX(updated_at, ?)
           WHERE id = ?`,
        )
        .run(project, origin, title, title, now, existing.id)
      return existing.id
    }
    const id = threadKey(driver, sessionId)
    this.db.query("DELETE FROM threads WHERE driver = ? AND native_session_id = ? AND deleted = 1 AND id != ?").run(driver, sessionId, id)
    this.db
      .query(
        `INSERT INTO threads (id, project, origin_project, driver, native_session_id, title, updated_at, deleted)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(id) DO UPDATE SET
           deleted = 0,
           title = CASE WHEN threads.title = '' AND excluded.title != '' THEN excluded.title ELSE threads.title END,
           updated_at = MAX(threads.updated_at, excluded.updated_at)`,
      )
      .run(id, project, origin, driver, sessionId, title, now)
    return id
  }

  getThread(driver: AgentId, sessionId: string): MirroredThreadMeta | undefined {
    return this.resolveThread(driver, sessionId)
  }

  isDeleted(driver: AgentId, sessionId: string): boolean {
    if (this.closed) return false
    const row = this.db
      .query<{ deleted: number }, [string, string, string]>(
        "SELECT deleted FROM threads WHERE (id = ? OR (driver = ? AND native_session_id = ?)) AND deleted = 1 LIMIT 1",
      )
      .get(threadKey(driver, sessionId), driver, sessionId)
    return row?.deleted === 1
  }

  list(driver: AgentId, dir: string): ListedThread[] {
    if (this.closed) return []
    const rows = this.db
      .query<{ id: string; native_session_id: string | null; title: string; branch: string | null; origin_project: string; updated_at: number }, [string, string]>(
        `SELECT id, native_session_id, title, branch, origin_project, updated_at FROM threads
         WHERE driver = ? AND project = ? AND deleted = 0 AND (native_session_id IS NOT NULL OR replay_reason IS NOT NULL)
         ORDER BY updated_at DESC`,
      )
      .all(driver, dir)
    return rows.map((row) => ({
      id: row.native_session_id ?? row.id,
      title: row.title,
      ...(row.branch ? { branch: row.branch } : {}),
      dir: row.origin_project,
      updatedAt: row.updated_at,
    }))
  }

  listInFolders(folders: readonly string[]): MirroredThreadMeta[] {
    if (this.closed || !folders.length) return []
    const placeholders = folders.map(() => "?").join(", ")
    const stmt = this.db.prepare<ThreadRow, string[]>(
      `SELECT * FROM threads
       WHERE deleted = 0 AND driver IS NOT NULL AND (native_session_id IS NOT NULL OR replay_reason IS NOT NULL)
         AND (project IN (${placeholders}) OR origin_project IN (${placeholders}))
       ORDER BY updated_at DESC`,
    )
    try {
      return stmt.all(...folders, ...folders).map(mapThreadRow)
    } finally {
      stmt.finalize()
    }
  }

  history(driver: AgentId, sessionId: string): ThreadItem[] {
    return this.getItems(driver, sessionId)
  }

  hasItemsById(threadId: string): boolean {
    if (this.closed) return false
    return this.db.query<{ found: number }, [string]>("SELECT 1 AS found FROM items WHERE thread_id = ? LIMIT 1").get(threadId) !== null
  }

  getItemsById(threadId: string): ThreadItem[] {
    if (this.closed) return []
    const rows = this.db
      .query<{ payload_json: string }, [string]>("SELECT payload_json FROM items WHERE thread_id = ? ORDER BY seq ASC")
      .all(threadId)
    return rows.map((row) => this.blobs.hydrateItem(JSON.parse(row.payload_json) as StoredThreadItem))
  }

  upsertItemById(threadId: string, item: ThreadItem, turnId?: string) {
    if (this.closed || UNSAVED.has(item.type)) return
    if (item.type === "user") this.writeItemTx(threadId, item, turnId)
    else this.writeItemRow(threadId, item, turnId)
  }

  removeItemsById(threadId: string, ids: readonly string[]) {
    if (this.closed || !ids.length) return
    this.db.transaction(() => {
      for (const id of ids) {
        this.db.query("DELETE FROM items WHERE thread_id = ? AND id = ?").run(threadId, id)
        this.db.query("DELETE FROM blob_refs WHERE owner_id = ?").run(`item:${threadId}:${id}`)
      }
      this.db.query("UPDATE threads SET updated_at = ? WHERE id = ?").run(Date.now(), threadId)
    })()
  }

  importItemsById(threadId: string, items: readonly ThreadItem[], title?: string, updatedAt?: number) {
    if (this.closed || this.hasItemsById(threadId)) return
    this.db.transaction(() => this.insertImportedItemsForId(threadId, items, title, updatedAt))()
  }

  private insertImportedItemsForId(threadId: string, items: readonly ThreadItem[], title?: string, updatedAt?: number) {
    const firstUser = items.find((item): item is Extract<ThreadItem, { type: "user" }> => item.type === "user")
    const cleanedFirst = firstUser ? unwrapUserItem(firstUser) : undefined
    const resolvedTitle = title ?? (cleanedFirst?.type === "user" ? firstLine(cleanedFirst.text) : "")
    if (resolvedTitle || updatedAt !== undefined) {
      this.db
        .query(
          `UPDATE threads SET
             title = CASE WHEN title = '' AND ? != '' THEN ? ELSE title END,
             updated_at = MAX(updated_at, ?)
           WHERE id = ?`,
        )
        .run(resolvedTitle, resolvedTitle, updatedAt ?? 0, threadId)
    }
    let seq = 1
    for (const raw of items) {
      if (UNSAVED.has(raw.type)) continue
      const clean = unwrapUserItem(raw)
      const { item: stored, blobIds } = this.blobs.externalizeItem(clean)
      this.db
        .query(
          `INSERT INTO items (thread_id, seq, id, turn_id, kind, payload_json)
           VALUES (?, ?, ?, NULL, ?, ?)
           ON CONFLICT(thread_id, id) DO UPDATE SET
             seq = excluded.seq,
             kind = excluded.kind,
             payload_json = excluded.payload_json`,
        )
        .run(threadId, seq++, clean.id, clean.type, JSON.stringify(stored))
      if (clean.type === "user") this.replaceBlobRefs(`item:${threadId}:${clean.id}`, blobIds)
    }
  }

  hasItems(driver: AgentId, sessionId: string): boolean {
    if (this.closed) return false
    return this.hasItemsById(this.resolveThreadId(driver, sessionId))
  }

  getItems(driver: AgentId, sessionId: string): ThreadItem[] {
    if (this.closed) return []
    return this.getItemsById(this.resolveThreadId(driver, sessionId))
  }

  upsertItem(driver: AgentId, sessionId: string, project: string, item: ThreadItem, turnId?: string) {
    if (this.closed || UNSAVED.has(item.type)) return
    this.db.transaction(() => {
      const threadId = this.ensureThread(driver, sessionId, project)
      this.writeItemRow(threadId, item, turnId)
    })()
  }

  private writeItemRow(threadId: string, raw: ThreadItem, turnId?: string) {
    const clean = unwrapUserItem(raw)
    const { item: stored, blobIds } = this.blobs.externalizeItem(clean)
    const now = Date.now()
    this.db
      .query(
        `INSERT INTO items (thread_id, seq, id, turn_id, kind, payload_json)
         VALUES (?, COALESCE((SELECT seq FROM items WHERE thread_id = ? AND id = ?), (SELECT COALESCE(MAX(seq), 0) + 1 FROM items WHERE thread_id = ?)), ?, ?, ?, ?)
         ON CONFLICT(thread_id, id) DO UPDATE SET
           kind = excluded.kind,
           payload_json = excluded.payload_json,
           turn_id = COALESCE(excluded.turn_id, items.turn_id)`,
      )
      .run(threadId, threadId, clean.id, threadId, clean.id, turnId ?? null, clean.type, JSON.stringify(stored))
    // Only user items can carry image blobs; skip blob_refs maintenance for tool/text/thinking/result items.
    if (clean.type === "user") this.replaceBlobRefs(`item:${threadId}:${clean.id}`, blobIds)
    const userTitle = clean.type === "user" ? firstLine(clean.text) : ""
    if (userTitle) {
      this.db
        .query("UPDATE threads SET title = CASE WHEN title = '' THEN ? ELSE title END, updated_at = ? WHERE id = ?")
        .run(userTitle, now, threadId)
    } else {
      this.db.query("UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId)
    }
  }

  removeItems(driver: AgentId, sessionId: string, ids: readonly string[]) {
    if (this.closed || !ids.length) return
    this.removeItemsById(this.resolveThreadId(driver, sessionId), ids)
  }

  importItems(driver: AgentId, sessionId: string, project: string, items: readonly ThreadItem[], title?: string, updatedAt?: number) {
    if (this.closed || this.hasItems(driver, sessionId)) return
    this.db.transaction(() => this.insertImportedItems(driver, sessionId, project, items, title, updatedAt))()
  }

  private insertImportedItems(driver: AgentId, sessionId: string, project: string, items: readonly ThreadItem[], title?: string, updatedAt?: number) {
    const threadId = this.ensureThread(driver, sessionId, project, {
      ...(title ? { title } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    })
    this.insertImportedItemsForId(threadId, items, title, updatedAt)
  }

  /** Creates a forked first-class thread copying items, turn summaries, and checkpoints from `sourceThreadId`. */
  createFork(
    sourceThreadId: string,
    opts: {
      readonly driver: AgentId
      readonly nativeSessionId?: string
      readonly project: string
      readonly title: string
      readonly upToMessageId?: string
      readonly replayReason?: ReplayReason
      readonly handoff?: StoredHandoff
    },
  ): string {
    this.assertOpen()
    const sourceMeta = this.getThreadById(sourceThreadId)
    const forkId = this.createThread({
      project: opts.project,
      driver: opts.driver,
      nativeSessionId: opts.nativeSessionId,
      title: opts.title,
      branch: sourceMeta?.branch,
      forkedFrom: sourceThreadId,
      handoff: opts.handoff,
      replayReason: opts.replayReason,
    })
    this.copyItemsById(sourceThreadId, forkId, opts.upToMessageId)
    return forkId
  }

  copyItemsById(fromId: string, toId: string, upToMessageId?: string) {
    if (this.closed) return
    let rows = this.db
      .query<{ seq: number; id: string; turn_id: string | null; kind: string; payload_json: string }, [string]>(
        "SELECT seq, id, turn_id, kind, payload_json FROM items WHERE thread_id = ? ORDER BY seq ASC",
      )
      .all(fromId)
    if (upToMessageId !== undefined) {
      const start = rows.findIndex((row) => row.id === upToMessageId && row.kind === "user")
      if (start < 0) throw new Error("Comet could not find that message in the thread's transcript.")
      let end = rows.length
      for (let index = start + 1; index < rows.length; index++) {
        const row = rows[index]!
        if (row.kind !== "user") continue
        const payload = JSON.parse(row.payload_json) as StoredThreadItem
        if (payload.type === "user" && !payload.steered && !payload.selfStarted) {
          end = index
          break
        }
      }
      rows = rows.slice(0, end)
    }
    const sourceMeta = this.db.query<{ branch: string | null }, [string]>("SELECT branch FROM threads WHERE id = ?").get(fromId)
    if (!rows.length && upToMessageId === undefined) return
    this.db.transaction(() => {
      if (sourceMeta?.branch) this.db.query("UPDATE threads SET branch = COALESCE(branch, ?) WHERE id = ?").run(sourceMeta.branch, toId)
      const keptMessages = new Set<string>()
      let seq = 1
      for (const row of rows) {
        if (row.kind === "user") keptMessages.add(row.id)
        this.db
          .query(
            `INSERT OR REPLACE INTO items (thread_id, seq, id, turn_id, kind, payload_json)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(toId, seq++, row.id, row.turn_id, row.kind, row.payload_json)
        const refRows = this.db
          .query<{ blob_id: string }, [string]>("SELECT blob_id FROM blob_refs WHERE owner_id = ?")
          .all(`item:${fromId}:${row.id}`)
        this.replaceBlobRefs(
          `item:${toId}:${row.id}`,
          refRows.map((entry) => entry.blob_id),
        )
      }
      for (const row of this.db
        .query<{ message_id: string; result_id: string | null; project: string; files_json: string }, [string]>(
          "SELECT message_id, result_id, project, files_json FROM turn_changes WHERE thread_id = ?",
        )
        .all(fromId)) {
        if (!keptMessages.has(row.message_id)) continue
        // Inherited fork summaries are display-only and represent no independent checkout edit by the fork.
        this.db
          .query("INSERT OR REPLACE INTO turn_changes (thread_id, message_id, result_id, project, ended_at, files_json) VALUES (?, ?, ?, ?, 0, ?)")
          .run(toId, row.message_id, row.result_id, row.project, row.files_json)
      }
      for (const row of this.db
        .query<{ message_id: string; project: string; pre_sha: string; post_sha: string | null }, [string]>(
          "SELECT message_id, project, pre_sha, post_sha FROM turn_checkpoints WHERE thread_id = ?",
        )
        .all(fromId)) {
        if (!keptMessages.has(row.message_id)) continue
        this.db
          .query("INSERT OR REPLACE INTO turn_checkpoints (thread_id, message_id, project, pre_sha, post_sha) VALUES (?, ?, ?, ?, ?)")
          .run(toId, row.message_id, row.project, row.pre_sha, row.post_sha)
      }
    })()
  }

  copyItems(fromDriver: AgentId, fromSessionId: string, toDriver: AgentId, toSessionId: string, project: string, upToMessageId?: string) {
    if (this.closed) return
    const fromId = this.resolveThreadId(fromDriver, fromSessionId)
    const hasRows = this.hasItemsById(fromId)
    if (!hasRows && upToMessageId === undefined) return
    const toId = this.ensureThread(toDriver, toSessionId, project)
    this.copyItemsById(fromId, toId, upToMessageId)
  }

  truncateFromById(threadId: string, messageId: string) {
    if (this.closed) return
    const target = this.db
      .query<{ seq: number }, [string, string]>("SELECT seq FROM items WHERE thread_id = ? AND id = ?")
      .get(threadId, messageId)
    if (!target) return
    this.db.transaction(() => {
      const victims = this.db
        .query<{ id: string }, [string, number]>("SELECT id FROM items WHERE thread_id = ? AND seq >= ?")
        .all(threadId, target.seq)
      this.db.query("DELETE FROM items WHERE thread_id = ? AND seq >= ?").run(threadId, target.seq)
      for (const victim of victims) {
        this.db.query("DELETE FROM blob_refs WHERE owner_id = ?").run(`item:${threadId}:${victim.id}`)
        this.db.query("DELETE FROM turn_changes WHERE thread_id = ? AND message_id = ?").run(threadId, victim.id)
        this.db.query("DELETE FROM turn_checkpoints WHERE thread_id = ? AND message_id = ?").run(threadId, victim.id)
      }
      this.db.query("UPDATE threads SET updated_at = ? WHERE id = ?").run(Date.now(), threadId)
    })()
  }

  truncateFrom(driver: AgentId, sessionId: string, messageId: string) {
    if (this.closed) return
    this.truncateFromById(this.resolveThreadId(driver, sessionId), messageId)
  }

  setReplayReason(driver: AgentId, sessionId: string, reason: ReplayReason | undefined) {
    if (this.closed) return
    this.db.query("UPDATE threads SET replay_reason = ?, updated_at = ? WHERE id = ?").run(reason ?? null, Date.now(), this.resolveThreadId(driver, sessionId))
  }

  renameThread(driver: AgentId, sessionId: string, title: string, project?: string) {
    if (this.closed) return
    const threadId = threadKey(driver, sessionId)
    if (project) this.ensureThread(driver, sessionId, project, { title })
    this.db.query("UPDATE threads SET title = ?, updated_at = ? WHERE id = ?").run(title, Date.now(), threadId)
  }

  moveThread(driver: AgentId, sessionId: string, project: string, movedAtMsgId?: string) {
    if (this.closed) return
    const threadId = this.ensureThread(driver, sessionId, project)
    this.db
      .query("UPDATE threads SET project = ?, moved_at_msg_id = COALESCE(?, moved_at_msg_id), updated_at = ? WHERE id = ?")
      .run(project, movedAtMsgId ?? null, Date.now(), threadId)
  }

  setFork(driver: AgentId, sessionId: string, project: string, forkedFrom: string, handoffFrom?: string) {
    if (this.closed) return
    const threadId = this.ensureThread(driver, sessionId, project)
    this.db
      .query("UPDATE threads SET forked_from = ?, handoff_from = COALESCE(?, handoff_from), updated_at = ? WHERE id = ?")
      .run(forkedFrom, handoffFrom ?? null, Date.now(), threadId)
  }

  setHandoff(driver: AgentId, sessionId: string, project: string, handoffFrom: string) {
    if (this.closed) return
    const threadId = this.ensureThread(driver, sessionId, project)
    this.db.query("UPDATE threads SET handoff_from = ?, updated_at = ? WHERE id = ?").run(handoffFrom, Date.now(), threadId)
  }

  setCheckpoints(
    driver: AgentId,
    sessionId: string,
    project: string,
    checkpoints: {
      readonly threadStart?: string
      readonly turnFrom?: string
      readonly turnTo?: string
      readonly branch?: string
    },
  ) {
    if (this.closed) return
    const threadId = this.ensureThread(driver, sessionId, project)
    this.db
      .query(
        `UPDATE threads SET
           thread_start_sha = COALESCE(?, thread_start_sha),
           turn_from_sha = COALESCE(?, turn_from_sha),
           turn_to_sha = COALESCE(?, turn_to_sha),
           branch = COALESCE(?, branch),
           updated_at = ?
         WHERE id = ?`,
      )
      .run(checkpoints.threadStart ?? null, checkpoints.turnFrom ?? null, checkpoints.turnTo ?? null, checkpoints.branch ?? null, Date.now(), threadId)
  }

  setContext(driver: AgentId, sessionId: string, project: string, context: ContextReading) {
    if (this.closed) return
    const threadId = this.ensureThread(driver, sessionId, project)
    this.db.query("UPDATE threads SET context_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(context), Date.now(), threadId)
  }

  deleteById(threadId: string) {
    if (this.closed) return
    this.db.transaction(() => {
      const existing = this.db
        .query<{ driver: string | null; native_session_id: string | null }, [string]>("SELECT driver, native_session_id FROM threads WHERE id = ?")
        .get(threadId)
      const itemRows = this.db.query<{ id: string }, [string]>("SELECT id FROM items WHERE thread_id = ?").all(threadId)
      for (const row of itemRows) {
        this.db.query("DELETE FROM blob_refs WHERE owner_id = ?").run(`item:${threadId}:${row.id}`)
      }
      this.db.query("DELETE FROM keyed_threads WHERE thread_id = ?").run(threadId)
      this.db.query("DELETE FROM items WHERE thread_id = ?").run(threadId)
      this.db.query("DELETE FROM turn_changes WHERE thread_id = ?").run(threadId)
      this.db.query("DELETE FROM turn_checkpoints WHERE thread_id = ?").run(threadId)
      if (existing?.driver && existing.native_session_id) {
        this.db
          .query(
            `UPDATE threads SET deleted = 1, plugin_key = NULL, forked_from = NULL, handoff_from = NULL, handoff_json = NULL,
               rewind_json = NULL, replay_reason = NULL, updated_at = ? WHERE id = ?`,
          )
          .run(Date.now(), threadId)
      } else {
        this.db.query("DELETE FROM threads WHERE id = ?").run(threadId)
      }
    })()
  }

  delete(driver: AgentId, sessionId: string) {
    if (this.closed) return
    const existing = this.resolveThread(driver, sessionId)
    if (existing) {
      this.deleteById(existing.id)
      return
    }
    const threadId = threadKey(driver, sessionId)
    this.db
      .query(
        `INSERT INTO threads (id, project, origin_project, driver, native_session_id, title, updated_at, deleted)
         VALUES (?, '', '', ?, ?, '', ?, 1)
         ON CONFLICT(id) DO UPDATE SET deleted = 1, replay_reason = NULL, updated_at = excluded.updated_at`,
      )
      .run(threadId, driver, sessionId, Date.now())
  }

  saveTurnCheckpointById(threadId: string, project: string, messageId: string, preSha: string, postSha?: string) {
    if (this.closed) return
    this.db
      .query(
        `INSERT INTO turn_checkpoints (thread_id, message_id, project, pre_sha, post_sha)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(thread_id, message_id) DO UPDATE SET
           pre_sha = COALESCE(turn_checkpoints.pre_sha, excluded.pre_sha),
           post_sha = COALESCE(excluded.post_sha, turn_checkpoints.post_sha)`,
      )
      .run(threadId, messageId, project, preSha, postSha ?? null)
  }

  getTurnCheckpointById(threadId: string, messageId: string): string | undefined {
    if (this.closed) return undefined
    return (
      this.db
        .query<{ pre_sha: string }, [string, string]>("SELECT pre_sha FROM turn_checkpoints WHERE thread_id = ? AND message_id = ?")
        .get(threadId, messageId)?.pre_sha ?? undefined
    )
  }

  saveTurnCheckpoint(driver: AgentId, sessionId: string, project: string, messageId: string, preSha: string, postSha?: string) {
    if (this.closed) return
    const threadId = this.ensureThread(driver, sessionId, project)
    this.saveTurnCheckpointById(threadId, project, messageId, preSha, postSha)
  }

  getTurnCheckpoint(driver: AgentId, sessionId: string, messageId: string): string | undefined {
    if (this.closed) return undefined
    return this.getTurnCheckpointById(this.resolveThreadId(driver, sessionId), messageId)
  }

  allCheckpoints(): { readonly project: string; readonly commits: readonly string[] }[] {
    if (this.closed) return []
    const byProject = new Map<string, Set<string>>()
    const add = (project: string, sha: string | null) => {
      if (!project || !sha) return
      let set = byProject.get(project)
      if (!set) {
        set = new Set()
        byProject.set(project, set)
      }
      set.add(sha)
    }
    for (const row of this.db.query<{ project: string; thread_start_sha: string | null; turn_from_sha: string | null; turn_to_sha: string | null }, []>("SELECT project, thread_start_sha, turn_from_sha, turn_to_sha FROM threads WHERE deleted = 0").all()) {
      add(row.project, row.thread_start_sha)
      add(row.project, row.turn_from_sha)
      add(row.project, row.turn_to_sha)
    }
    for (const row of this.db.query<{ project: string; pre_sha: string; post_sha: string | null }, []>("SELECT tc.project, tc.pre_sha, tc.post_sha FROM turn_checkpoints tc JOIN threads t ON t.id = tc.thread_id WHERE t.deleted = 0").all()) {
      add(row.project, row.pre_sha)
      add(row.project, row.post_sha)
    }
    return [...byProject.entries()].map(([project, commits]) => ({ project, commits: [...commits] }))
  }

  saveTurnChangesById(
    threadId: string,
    project: string,
    messageId: string,
    files: readonly ChangedFile[],
    endedAt: number,
    resultId?: string,
  ) {
    if (this.closed || !files.length) return
    this.db
      .query(
        `INSERT INTO turn_changes (thread_id, message_id, result_id, project, ended_at, files_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id, message_id) DO UPDATE SET
           result_id = COALESCE(excluded.result_id, turn_changes.result_id),
           project = excluded.project,
           ended_at = excluded.ended_at,
           files_json = excluded.files_json`,
      )
      .run(threadId, messageId, resultId ?? null, project, endedAt, JSON.stringify(files))
  }

  getTurnChangesById(threadId: string): {
    readonly byMessage: Readonly<Record<string, readonly ChangedFile[]>>
    readonly byResult: Readonly<Record<string, { readonly messageId: string; readonly files: readonly ChangedFile[] }>>
    readonly endedAtByMessage: Readonly<Record<string, number>>
  } {
    if (this.closed) return { byMessage: {}, byResult: {}, endedAtByMessage: {} }
    const rows = this.db
      .query<{ message_id: string; result_id: string | null; ended_at: number; files_json: string }, [string]>(
        "SELECT message_id, result_id, ended_at, files_json FROM turn_changes WHERE thread_id = ?",
      )
      .all(threadId)
    const byMessage: Record<string, readonly ChangedFile[]> = {}
    const byResult: Record<string, { readonly messageId: string; readonly files: readonly ChangedFile[] }> = {}
    const endedAtByMessage: Record<string, number> = {}
    for (const row of rows) {
      const files = JSON.parse(row.files_json) as readonly ChangedFile[]
      byMessage[row.message_id] = files
      if (row.ended_at > 0) endedAtByMessage[row.message_id] = row.ended_at
      if (row.result_id) byResult[row.result_id] = { messageId: row.message_id, files }
    }
    return { byMessage, byResult, endedAtByMessage }
  }

  saveTurnChanges(
    driver: AgentId,
    sessionId: string,
    project: string,
    messageId: string,
    files: readonly ChangedFile[],
    endedAt: number,
    resultId?: string,
  ) {
    if (this.closed || !files.length) return
    const threadId = this.ensureThread(driver, sessionId, project)
    this.saveTurnChangesById(threadId, project, messageId, files, endedAt, resultId)
  }

  getTurnChanges(driver: AgentId, sessionId: string): {
    readonly byMessage: Readonly<Record<string, readonly ChangedFile[]>>
    readonly byResult: Readonly<Record<string, { readonly messageId: string; readonly files: readonly ChangedFile[] }>>
  } {
    if (this.closed) return { byMessage: {}, byResult: {} }
    return this.getTurnChangesById(this.resolveThreadId(driver, sessionId))
  }

  changedByOthers(
    folders: readonly string[],
    excludeThreadId: string | undefined,
    since: number,
    ownFiles?: ReadonlySet<string>,
    excludeMessageIds?: ReadonlySet<string>,
  ): string[] {
    if (this.closed || !folders.length || (ownFiles !== undefined && !ownFiles.size)) return []
    const placeholders = folders.map(() => "?").join(", ")
    const stmt = this.db.prepare<{ thread_id: string; message_id: string; files_json: string }, (string | number)[]>(
      `SELECT thread_id, message_id, files_json FROM turn_changes WHERE project IN (${placeholders}) AND ended_at > ?`,
    )
    let rows: { thread_id: string; message_id: string; files_json: string }[]
    try {
      rows = stmt.all(...folders, since)
    } finally {
      stmt.finalize()
    }
    const theirs = new Set<string>()
    for (const row of rows) {
      if (excludeThreadId && row.thread_id === excludeThreadId) continue
      if (excludeMessageIds?.has(row.message_id)) continue
      const files = JSON.parse(row.files_json) as readonly ChangedFile[]
      for (const file of files) if (!ownFiles || ownFiles.has(file.path)) theirs.add(file.path)
    }
    return [...theirs]
  }

  getQueue(ownerId: string): { readonly messages: StoredQueueMessage[]; readonly held: boolean } {
    if (this.closed) return { messages: [], held: false }
    const rows = this.db
      .query<{ id: string; text: string; blobs_json: string; new_worktree: number }, [string]>(
        "SELECT id, text, blobs_json, new_worktree FROM queue WHERE owner_id = ? ORDER BY seq ASC",
      )
      .all(ownerId)
    const state = this.db.query<{ held: number }, [string]>("SELECT held FROM queue_state WHERE owner_id = ?").get(ownerId)
    const messages = rows.map((row): StoredQueueMessage => {
      const refs = JSON.parse(row.blobs_json) as readonly BlobRef[]
      const images = refs.length ? this.blobs.hydrate(refs) : []
      return {
        id: row.id,
        text: row.text,
        ...(images.length ? { images } : {}),
        ...(row.new_worktree ? { newWorktree: true } : {}),
      }
    })
    return { messages, held: (state?.held ?? 0) === 1 && messages.length > 0 }
  }

  setQueue(ownerId: string, messages: readonly StoredQueueMessage[], held: boolean) {
    if (this.closed) return
    this.db.transaction(() => {
      this.db.query("DELETE FROM queue WHERE owner_id = ?").run(ownerId)
      const blobIds: string[] = []
      let seq = 1
      for (const message of messages) {
        const refs = message.images?.length ? this.blobs.externalize(message.images) : []
        for (const ref of refs) blobIds.push(ref.id)
        this.db
          .query("INSERT INTO queue (owner_id, seq, id, text, blobs_json, new_worktree) VALUES (?, ?, ?, ?, ?, ?)")
          .run(ownerId, seq++, message.id, message.text, JSON.stringify(refs), message.newWorktree ? 1 : 0)
      }
      if (messages.length) {
        this.db
          .query(
            `INSERT INTO queue_state (owner_id, held) VALUES (?, ?)
             ON CONFLICT(owner_id) DO UPDATE SET held = excluded.held`,
          )
          .run(ownerId, held ? 1 : 0)
      } else {
        this.db.query("DELETE FROM queue_state WHERE owner_id = ?").run(ownerId)
      }
      this.replaceBlobRefs(`queue:${ownerId}`, blobIds)
    })()
  }

  isQueueHeld(ownerId: string): boolean {
    if (this.closed) return false
    const row = this.db
      .query<{ held: number }, [string]>(
        "SELECT s.held FROM queue_state s WHERE s.owner_id = ? AND s.held = 1 AND EXISTS(SELECT 1 FROM queue q WHERE q.owner_id = s.owner_id)",
      )
      .get(ownerId)
    return row !== null
  }

  hasQueueItem(ownerId: string, id: string): boolean {
    if (this.closed) return false
    return this.db.query<{ found: number }, [string, string]>("SELECT 1 AS found FROM queue WHERE owner_id = ? AND id = ? LIMIT 1").get(ownerId, id) !== null
  }

  hasQueue(ownerId: string): boolean {
    if (this.closed) return false
    return this.db.query<{ found: number }, [string]>("SELECT 1 AS found FROM queue WHERE owner_id = ? LIMIT 1").get(ownerId) !== null
  }

  setQueueHeld(ownerId: string, held: boolean): boolean {
    if (this.closed) return false
    let changed = false
    this.db.transaction(() => {
      const has = this.db.query<{ found: number }, [string]>("SELECT 1 AS found FROM queue WHERE owner_id = ? LIMIT 1").get(ownerId) !== null
      if (!has) {
        const res = this.db.query("DELETE FROM queue_state WHERE owner_id = ?").run(ownerId)
        changed = res.changes > 0
        return
      }
      this.db
        .query(
          `INSERT INTO queue_state (owner_id, held) VALUES (?, ?)
           ON CONFLICT(owner_id) DO UPDATE SET held = excluded.held`,
        )
        .run(ownerId, held ? 1 : 0)
      changed = true
    })()
    return changed
  }

  removeQueueItem(ownerId: string, id: string): boolean {
    if (this.closed) return false
    let removed = false
    this.db.transaction(() => {
      const existing = this.db.query<{ blobs_json: string }, [string, string]>("SELECT blobs_json FROM queue WHERE owner_id = ? AND id = ?").get(ownerId, id)
      if (!existing) return
      removed = true
      this.db.query("DELETE FROM queue WHERE owner_id = ? AND id = ?").run(ownerId, id)
      const remaining = this.db.query<{ blobs_json: string }, [string]>("SELECT blobs_json FROM queue WHERE owner_id = ?").all(ownerId)
      if (!remaining.length) {
        this.db.query("DELETE FROM queue_state WHERE owner_id = ?").run(ownerId)
        this.db.query("DELETE FROM blob_refs WHERE owner_id = ?").run(`queue:${ownerId}`)
        return
      }
      if (existing.blobs_json !== "[]") {
        const blobIds: string[] = []
        for (const row of remaining) {
          if (row.blobs_json === "[]") continue
          for (const ref of JSON.parse(row.blobs_json) as readonly BlobRef[]) blobIds.push(ref.id)
        }
        this.replaceBlobRefs(`queue:${ownerId}`, blobIds)
      }
    })()
    return removed
  }

  clearQueueWorktreeFlag(ownerId: string): boolean {
    if (this.closed) return false
    const res = this.db.query("UPDATE queue SET new_worktree = 0 WHERE owner_id = ? AND new_worktree != 0").run(ownerId)
    return res.changes > 0
  }

  deleteQueue(ownerId: string): boolean {
    if (this.closed) return false
    let had = false
    this.db.transaction(() => {
      const q = this.db.query("DELETE FROM queue WHERE owner_id = ?").run(ownerId)
      const s = this.db.query("DELETE FROM queue_state WHERE owner_id = ?").run(ownerId)
      this.db.query("DELETE FROM blob_refs WHERE owner_id = ?").run(`queue:${ownerId}`)
      had = q.changes > 0 || s.changes > 0
    })()
    return had
  }

  setKeyedThread(project: string, pluginKey: string, threadId: string) {
    if (this.closed) return
    this.db.transaction(() => {
      this.db.query("UPDATE threads SET plugin_key = ? WHERE id = ?").run(pluginKey, threadId)
      this.db
        .query("INSERT OR REPLACE INTO keyed_threads (project, plugin_key, thread_id) VALUES (?, ?, ?)")
        .run(project, pluginKey, threadId)
    })()
  }

  getKeyedThread(project: string, pluginKey: string): MirroredThreadMeta | undefined {
    if (this.closed) return undefined
    const row = this.db
      .query<ThreadRow, [string, string]>(
        "SELECT t.* FROM keyed_threads k JOIN threads t ON t.id = k.thread_id WHERE k.project = ? AND k.plugin_key = ? AND t.deleted = 0",
      )
      .get(project, pluginKey)
    return row ? mapThreadRow(row) : undefined
  }

  takeKeyedThread(project: string, pluginKey: string): MirroredThreadMeta | undefined {
    if (this.closed) return undefined
    const found = this.getKeyedThread(project, pluginKey)
    if (found) this.db.query("DELETE FROM keyed_threads WHERE project = ? AND plugin_key = ?").run(project, pluginKey)
    return found
  }

  deleteKeyedThread(project: string, pluginKey: string) {
    if (this.closed) return
    this.db.query("DELETE FROM keyed_threads WHERE project = ? AND plugin_key = ?").run(project, pluginKey)
  }

  listKeyedThreads(): { readonly project: string; readonly pluginKey: string; readonly thread: MirroredThreadMeta }[] {
    if (this.closed) return []
    const rows = this.db
      .query<ThreadRow & { readonly k_project: string; readonly k_plugin_key: string }, []>(
        "SELECT t.*, k.project AS k_project, k.plugin_key AS k_plugin_key FROM keyed_threads k JOIN threads t ON t.id = k.thread_id WHERE t.deleted = 0",
      )
      .all()
    return rows.map((row) => ({ project: row.k_project, pluginKey: row.k_plugin_key, thread: mapThreadRow(row) }))
  }

  moveQueue(fromOwnerId: string, toOwnerId: string, hold?: boolean) {
    if (this.closed || fromOwnerId === toOwnerId) return
    // Move rows and blob references directly in SQL without reading or re-hashing image blobs on disk.
    this.db.transaction(() => {
      this.db.query("DELETE FROM queue WHERE owner_id = ?").run(toOwnerId)
      this.db.query("DELETE FROM queue_state WHERE owner_id = ?").run(toOwnerId)
      this.db.query("DELETE FROM blob_refs WHERE owner_id = ?").run(`queue:${toOwnerId}`)
      const moved = this.db.query("UPDATE queue SET owner_id = ? WHERE owner_id = ?").run(toOwnerId, fromOwnerId)
      const fromState = this.db.query<{ held: number }, [string]>("SELECT held FROM queue_state WHERE owner_id = ?").get(fromOwnerId)
      this.db.query("DELETE FROM queue_state WHERE owner_id = ?").run(fromOwnerId)
      if (moved.changes > 0) {
        const nextHeld = hold !== undefined ? (hold ? 1 : 0) : (fromState?.held ?? 0)
        this.db.query("INSERT OR REPLACE INTO queue_state (owner_id, held) VALUES (?, ?)").run(toOwnerId, nextHeld)
        this.db.query("UPDATE blob_refs SET owner_id = ? WHERE owner_id = ?").run(`queue:${toOwnerId}`, `queue:${fromOwnerId}`)
      } else {
        this.db.query("DELETE FROM blob_refs WHERE owner_id = ?").run(`queue:${fromOwnerId}`)
      }
    })()
  }

  holdAllQueues() {
    if (this.closed) return
    this.db.query("INSERT OR REPLACE INTO queue_state (owner_id, held) SELECT DISTINCT owner_id, 1 FROM queue").run()
  }

  holdQueues(ownerIds: readonly string[]) {
    if (this.closed || !ownerIds.length) return
    const anyRow = this.db.query<{ found: number }, []>("SELECT 1 AS found FROM queue LIMIT 1").get()
    if (!anyRow) return
    const placeholders = ownerIds.map(() => "?").join(", ")
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO queue_state (owner_id, held)
       SELECT DISTINCT owner_id, 1 FROM queue WHERE owner_id IN (${placeholders})`,
    )
    try {
      stmt.run(...ownerIds)
    } finally {
      stmt.finalize()
    }
  }

  /** Creates a `SessionMirror` for `SessionRunner` that buffers pre-bind events and text/thought deltas without per-token SQLite writes. */
  recorder(driver: AgentId, dir: string, options: DriverSessionConfig): SessionMirror | undefined {
    if (options.ephemeral) return undefined
    const fixedThreadId = options.threadId
    let sessionId = options.resume
    const project = dir
    let lost = false
    const buffered: ThreadEvent[] = []
    const streaming = new Map<string, { text: string }>()
    const streamingThoughts = new Map<string, { text: string; label?: string; dirty: boolean }>()
    let turnId: string | undefined

    const activeThreadId = () => fixedThreadId ?? (sessionId ? this.ensureThread(driver, sessionId, project) : undefined)

    const flushStreaming = () => {
      const threadId = activeThreadId()
      if (!threadId || (!streaming.size && !streamingThoughts.size)) return
      const entries = [...streaming.entries()]
      const thoughtEntries = [...streamingThoughts.entries()].filter(([, entry]) => entry.dirty)
      streaming.clear()
      streamingThoughts.clear()
      if (!entries.length && !thoughtEntries.length) return
      this.db.transaction(() => {
        for (const [id, entry] of entries) {
          this.writeItemRow(threadId, { type: "text", id, text: entry.text, done: true }, turnId)
        }
        for (const [id, entry] of thoughtEntries) {
          this.writeItemRow(threadId, { type: "thinking", id, text: entry.text, kind: "thought", label: entry.label ?? thoughtLine(entry.text) }, turnId)
        }
      })()
    }

    const applyEvent = (event: ThreadEvent) => {
      const threadId = activeThreadId()
      if (!threadId) return
      if (event.kind === "text.delta") {
        const entry = streaming.get(event.id)
        if (entry) entry.text += event.delta
        else streaming.set(event.id, { text: event.delta })
        return
      }
      if (event.kind === "thought.delta") {
        const entry = streamingThoughts.get(event.id)
        if (entry) {
          entry.text += event.delta
          if (event.label !== undefined) entry.label = event.label
          entry.dirty = true
        } else {
          streamingThoughts.set(event.id, { text: event.delta, ...(event.label !== undefined ? { label: event.label } : {}), dirty: true })
        }
        return
      }
      if (event.kind === "context") {
        this.updateThreadById(threadId, { context: event.reading })
        return
      }
      if (event.kind === "status") {
        if (!event.busy) {
          flushStreaming()
          turnId = undefined
        }
        return
      }
      if (event.kind === "items.remove") {
        for (const id of event.ids) {
          streaming.delete(id)
          streamingThoughts.delete(id)
        }
        this.removeItemsById(threadId, event.ids)
        return
      }
      if (event.kind !== "item") return
      const item = event.item
      if (item.type !== "thinking" && streamingThoughts.size) flushStreaming()
      if (item.type === "user" && !item.steered && !item.selfStarted) turnId = item.id
      if (item.type === "text") {
        if (!item.done) {
          streaming.set(item.id, { text: item.text })
          this.upsertItemById(threadId, item, turnId)
          return
        }
        streaming.delete(item.id)
      }
      if (item.type === "thinking") {
        streamingThoughts.set(item.id, { text: item.text ?? "", label: item.label, dirty: false })
      }
      this.upsertItemById(threadId, item, turnId)
    }

    return {
      take: (event) => {
        if (this.closed || lost) return
        if (!sessionId) {
          buffered.push(event)
          return
        }
        applyEvent(event)
      },
      bind: (id) => {
        if (this.closed) return
        lost = false
        const firstBind = sessionId !== id
        sessionId = id
        this.db.transaction(() => {
          if (fixedThreadId) {
            this.bindNativeSession(fixedThreadId, driver, id, project)
            if (buffered.length) {
              for (const event of buffered.splice(0)) applyEvent(event)
            } else if (firstBind) {
              flushStreaming()
            }
            return
          }
          this.ensureThread(driver, id, project)
          if (buffered.length) {
            for (const event of buffered.splice(0)) applyEvent(event)
          } else if (firstBind) {
            flushStreaming()
          }
        })()
      },
      lost: () => {
        lost = true
        sessionId = undefined
        buffered.length = 0
        streaming.clear()
        streamingThoughts.clear()
        turnId = undefined
      },
      renamed: (title) => {
        const threadId = activeThreadId()
        if (threadId) this.updateThreadById(threadId, { title })
      },
      flush: () => {
        if (this.closed || lost || !activeThreadId()) return
        flushStreaming()
      },
    }
  }

  /** One-time idempotent import of legacy Antigravity JSON thread records into `comet.db`. */
  importLegacyAntigravityThreads(folder: string): number {
    if (this.closed) return 0
    const metaKey = `legacy_antigravity_imported:${folder}`
    if (this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(metaKey)) return 0
    if (!existsSync(folder)) return 0
    let names: string[]
    try {
      names = readdirSync(folder).filter((name) => name.endsWith(".json"))
    } catch {
      return 0
    }
    let imported = 0
    this.db.transaction(() => {
      for (const name of names) {
        const sessionId = name.slice(0, -".json".length)
        if (!sessionId || this.isDeleted("antigravity", sessionId) || this.hasItems("antigravity", sessionId)) continue
        try {
          const parsed = JSON.parse(readFileSync(join(folder, name), "utf8")) as { dir?: string; title?: string; updatedAt?: number; items?: ThreadItem[] }
          if (!parsed?.dir || !Array.isArray(parsed.items)) continue
          const updatedAt = typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now()
          this.insertImportedItems("antigravity", sessionId, parsed.dir, parsed.items, parsed.title, updatedAt)
          imported++
        } catch {
          // Skip malformed legacy files cleanly without failing startup.
        }
      }
      this.db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')").run(metaKey)
    })()
    return imported
  }

  async sweepBlobs(minAgeMs = 60 * 60_000): Promise<number> {
    if (this.closed) return 0
    const rows = this.db.query<{ blob_id: string }, []>("SELECT DISTINCT blob_id FROM blob_refs").all()
    return this.blobs.sweep(new Set(rows.map((row) => row.blob_id)), minAgeMs)
  }

  private replaceBlobRefs(ownerId: string, blobIds: readonly string[]) {
    this.db.query("DELETE FROM blob_refs WHERE owner_id = ?").run(ownerId)
    for (const blobId of blobIds) {
      this.db.query("INSERT OR IGNORE INTO blob_refs (owner_id, blob_id) VALUES (?, ?)").run(ownerId, blobId)
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
