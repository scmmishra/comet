import type { AgentId, ChangedFile, ContextReading, ImageAttachment, ThreadEvent, ThreadItem } from "@comet/protocol"
import { Database, type Statement } from "bun:sqlite"
import { existsSync, mkdirSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { cometHome, parseJson, readJsonFile } from "../platform/data-files"
import { firstLine } from "../platform/text"
import { BlobStore, type BlobRef, type StoredThreadItem } from "./blobs"
import type { DriverSessionConfig, ListedThread, SessionMirror, ThreadMirror } from "./driver"
import { unwrapUserItem } from "./handoff"
import { thoughtLine } from "./steps"

export const loopDbPath = () => join(cometHome(), "comet.db")
export const newThreadId = () => `thr_${crypto.randomUUID()}`
export const threadKey = (driver: AgentId, sessionId: string) => `${driver}\n${sessionId}`

export interface StoredQueueMessage { readonly id: string; readonly text: string; readonly images?: readonly ImageAttachment[]; readonly newWorktree?: boolean; readonly clientId?: string }
export type ReplayReason = "fork" | "rewind"
export interface StoredRewind { readonly at: string; readonly from: string }
export interface StoredHandoff { readonly from: string; readonly fromModel?: string; readonly toModel?: string; readonly rewind?: StoredRewind }
export type TaskRunStatus = "completed" | "failed" | "cancelled" | "interrupted"
/** `stoppedBy` says that the user stopped the run, and not the agent that delegated the task. */
export interface StoredTaskResult { readonly run: number; readonly status: TaskRunStatus; readonly summary: string; readonly at: number; readonly output?: unknown; readonly stoppedBy?: "user"; readonly delivered?: true }
/** How the latest run of a task ended, if it has, with only the start of its summary, and how often the task used a tool. */
export type TaskWork = (Pick<StoredTaskResult, "status" | "summary" | "at"> | { readonly status: null; readonly summary: null; readonly at: null }) & { readonly toolUses: number }
/** `prompt` is what it shows it was asked. `startedAt` is when its latest run began, and `modelName` the name its model had then. A task from before Comet kept them has no `prompt` or `modelName`. */
export interface StoredTask { readonly model: string; readonly modelName?: string; readonly prompt?: string; readonly effort?: string; readonly role?: string; readonly run: number; readonly startedAt: number; readonly requestId?: string; /** The subagent of the thread's own agent that delegated it. The thread owns the task all the same. */ readonly startedBy?: string }

export interface MirroredThreadMeta {
  readonly id: string; readonly agent?: AgentId; readonly nativeSessionId?: string; readonly project: string; readonly originProject: string; readonly title: string
  readonly branch?: string; readonly pluginKey?: string; readonly forkedFrom?: string; readonly handoff?: StoredHandoff; readonly handoffFrom?: string
  readonly rewind?: StoredRewind; readonly movedAt?: string; readonly threadStart?: string; readonly turnFrom?: string; readonly turnTo?: string
  readonly context?: ContextReading; readonly replayReason?: ReplayReason; readonly updatedAt: number
  readonly parentThreadId?: string; readonly task?: StoredTask
}

export type CreateThreadOptions = { readonly project: string } & Partial<Omit<MirroredThreadMeta, "project" | "handoffFrom">>
type NullablePatchKeys = Exclude<keyof CreateThreadOptions, "id" | "project" | "originProject" | "title" | "updatedAt" | "parentThreadId">
export type UpdateThreadPatch = Partial<Pick<CreateThreadOptions, "project" | "originProject" | "title" | "updatedAt">> & { readonly [K in NullablePatchKeys]?: CreateThreadOptions[K] | null }
type ThreadRow = Record<string, string | number | null>
interface TaskRunRow { readonly thread_id: string; readonly run: number; readonly status: TaskRunStatus; readonly summary: string; readonly output_json: string | null; readonly stopped_by: "user" | null; readonly delivered: number; readonly at: number }

const UNSAVED = new Set<ThreadItem["type"]>(["permission", "question"])
// Bump whenever DDL or indexes change so existing DBs upgrade.
const CURRENT_SCHEMA_VERSION = 7
const THREAD_COLS = "id, project, origin_project, driver, native_session_id, title, branch, plugin_key, forked_from, handoff_from, handoff_json, rewind_json, moved_at_msg_id, thread_start_sha, turn_from_sha, turn_to_sha, context_json, replay_reason, parent_thread_id, task_json, updated_at, deleted"
const THREADS_DDL = `CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, project TEXT NOT NULL DEFAULT '', origin_project TEXT NOT NULL DEFAULT '', driver TEXT, native_session_id TEXT, title TEXT NOT NULL DEFAULT '', branch TEXT, plugin_key TEXT, forked_from TEXT, handoff_from TEXT, handoff_json TEXT, rewind_json TEXT, moved_at_msg_id TEXT, thread_start_sha TEXT, turn_from_sha TEXT, turn_to_sha TEXT, context_json TEXT, replay_reason TEXT, parent_thread_id TEXT, task_json TEXT, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);`
const SUMMARY_START = 200
const SWEEP_ROWS = 25
// Without a pause between the slices, a tab takes several times as long to load during the sweep, since its many short steps each wait for a slice.
const SWEEP_PAUSE_MS = 1
const NOT_A_TASK = "parent_thread_id IS NULL"

const STR_FIELDS: readonly [keyof MirroredThreadMeta, string][] = [
  ["agent", "driver"], ["nativeSessionId", "native_session_id"], ["branch", "branch"], ["pluginKey", "plugin_key"],
  ["forkedFrom", "forked_from"], ["movedAt", "moved_at_msg_id"], ["threadStart", "thread_start_sha"], ["turnFrom", "turn_from_sha"], ["turnTo", "turn_to_sha"],
  ["parentThreadId", "parent_thread_id"],
]
const PATCH_COLS: readonly [key: keyof UpdateThreadPatch, col: string, flags?: number][] = [
  // bit 1 = nonNull, bit 2 = json, bit 4 = touchesUpdatedAt
  ["project", "project", 5], ["originProject", "origin_project", 1], ["agent", "driver"], ["nativeSessionId", "native_session_id", 4],
  ["title", "title", 5], ["branch", "branch"], ["pluginKey", "plugin_key"], ["forkedFrom", "forked_from", 4],
  ["handoff", "handoff_json", 6], ["rewind", "rewind_json", 2], ["movedAt", "moved_at_msg_id", 4],
  ["threadStart", "thread_start_sha"], ["turnFrom", "turn_from_sha"], ["turnTo", "turn_to_sha"], ["context", "context_json", 2], ["replayReason", "replay_reason", 4],
  ["task", "task_json", 2],
]

function mapThreadRow(row: ThreadRow): MirroredThreadMeta {
  const out: Record<string, unknown> = { id: row.id, project: row.project, originProject: row.origin_project, title: row.title, updatedAt: row.updated_at }
  for (const [k, c] of STR_FIELDS) if (row[c]) out[k] = row[c]
  const handoff = parseJson<StoredHandoff>(row.handoff_json as string | null) ?? (row.handoff_from ? { from: row.handoff_from as string } : undefined)
  const handoffFrom = handoff?.from ?? (row.handoff_from as string | null) ?? undefined
  const rewind = parseJson<StoredRewind>(row.rewind_json as string | null)
  const context = parseJson<ContextReading>(row.context_json as string | null)
  const task = parseJson<StoredTask>(row.task_json as string | null)
  if (handoff) out.handoff = handoff
  if (handoffFrom) out.handoffFrom = handoffFrom
  if (rewind) out.rewind = rewind
  if (context) out.context = context
  if (task) out.task = task
  if (row.replay_reason === "fork" || row.replay_reason === "rewind") out.replayReason = row.replay_reason
  return out as unknown as MirroredThreadMeta
}

const mapTaskRun = (row: TaskRunRow): StoredTaskResult => ({
  run: row.run, status: row.status, summary: row.summary, at: row.at,
  ...(row.output_json !== null ? { output: JSON.parse(row.output_json) } : {}), ...(row.stopped_by ? { stoppedBy: row.stopped_by } : {}), ...(row.delivered ? { delivered: true as const } : {}),
})
const taskRunValues = ({ run, status, summary, output, stoppedBy, delivered, at }: StoredTaskResult) => [run, status, summary, output === undefined ? null : JSON.stringify(output), stoppedBy ?? null, delivered ? 1 : 0, at]
const placeholders = (values: readonly unknown[]) => values.map(() => "?").join(", ")

export class LoopStore implements ThreadMirror {
  readonly db: Database
  private closed = false
  private readonly writeItemTx: (threadId: string, item: ThreadItem, turnId?: string) => void

  constructor(path: string = loopDbPath(), readonly blobs: BlobStore = new BlobStore()) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
    this.db = new Database(path, { create: true })
    this.writeItemTx = this.db.transaction((threadId: string, item: ThreadItem, turnId?: string) => this.writeItemRow(threadId, item, turnId))
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000; PRAGMA mmap_size = 67108864;")
    const hasMeta = this.q("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get()
    const version = hasMeta ? Number(this.q<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value ?? "0") : 0
    if (version === CURRENT_SCHEMA_VERSION) { this.db.exec("PRAGMA foreign_keys = ON;"); return }
    this.db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);")
    if (version < 2 && this.q("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'threads'").get()) this.migrateV1ToV2()
    this.addColumns()
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      ${THREADS_DDL}
      CREATE TABLE IF NOT EXISTS items (thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, seq INTEGER NOT NULL, id TEXT NOT NULL, turn_id TEXT, kind TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY (thread_id, id));
      CREATE TABLE IF NOT EXISTS task_runs (thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, run INTEGER NOT NULL, status TEXT NOT NULL, summary TEXT NOT NULL, output_json TEXT, stopped_by TEXT, delivered INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, PRIMARY KEY (thread_id, run));
      CREATE TABLE IF NOT EXISTS turn_changes (thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, message_id TEXT NOT NULL, result_id TEXT, project TEXT NOT NULL, ended_at INTEGER NOT NULL, files_json TEXT NOT NULL, PRIMARY KEY (thread_id, message_id));
      CREATE TABLE IF NOT EXISTS turn_checkpoints (thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, message_id TEXT NOT NULL, project TEXT NOT NULL, pre_sha TEXT NOT NULL, post_sha TEXT, PRIMARY KEY (thread_id, message_id));
      CREATE TABLE IF NOT EXISTS queue (owner_id TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, blobs_json TEXT NOT NULL DEFAULT '[]', new_worktree INTEGER NOT NULL DEFAULT 0, client_id TEXT, PRIMARY KEY (owner_id, id));
      CREATE TABLE IF NOT EXISTS queue_state (owner_id TEXT PRIMARY KEY, held INTEGER NOT NULL DEFAULT 0);
      DROP TABLE IF EXISTS blob_refs;
      CREATE TABLE IF NOT EXISTS keyed_threads (project TEXT NOT NULL, plugin_key TEXT NOT NULL, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, PRIMARY KEY (project, plugin_key));
      CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_driver_native ON threads(driver, native_session_id) WHERE driver IS NOT NULL AND native_session_id IS NOT NULL AND deleted = 0;
      CREATE INDEX IF NOT EXISTS idx_threads_driver_native_deleted ON threads(driver, native_session_id) WHERE driver IS NOT NULL AND native_session_id IS NOT NULL AND deleted = 1;
      CREATE INDEX IF NOT EXISTS idx_threads_project_updated ON threads(project, deleted, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_threads_origin_updated ON threads(origin_project, deleted, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_threads_driver_project ON threads(driver, project, deleted, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_threads_plugin_key ON threads(project, plugin_key) WHERE plugin_key IS NOT NULL AND deleted = 0;
      CREATE INDEX IF NOT EXISTS idx_threads_parent ON threads(parent_thread_id) WHERE parent_thread_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_items_thread_seq ON items(thread_id, seq);
      CREATE INDEX IF NOT EXISTS idx_items_tools ON items(thread_id) WHERE kind = 'tool';
      CREATE INDEX IF NOT EXISTS idx_turn_changes_project_ended ON turn_changes(project, ended_at);
      CREATE INDEX IF NOT EXISTS idx_turn_checkpoints_project ON turn_checkpoints(project);
      CREATE INDEX IF NOT EXISTS idx_queue_owner_seq ON queue(owner_id, seq);
      CREATE INDEX IF NOT EXISTS idx_keyed_threads_thread_id ON keyed_threads(thread_id);
    `)
    this.moveTaskResults()
    this.dateTasks()
    this.q("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(CURRENT_SCHEMA_VERSION))
  }

  private q<R = unknown>(sql: string) { return this.db.query<R, (string | number | null)[]>(sql) }
  private tx<T>(fn: () => T): T { return this.db.transaction(fn)() }
  // Dynamic SQL statements would otherwise grow Bun's `db.query` cache unboundedly; prepare + finalize frees each statement.
  private withStmt<R, T>(sql: string, fn: (stmt: Statement<R, (string | number | null)[]>) => T): T {
    const stmt = this.db.prepare<R, (string | number | null)[]>(sql)
    try { return fn(stmt) } finally { stmt.finalize() }
  }
  private assertOpen() { if (this.closed) throw new Error("LoopStore is closed.") }
  get isClosed() { return this.closed }
  private rowMeta(sql: string, ...args: (string | number | null)[]): MirroredThreadMeta | undefined {
    if (this.closed) return undefined
    const row = this.q<ThreadRow>(sql).get(...args)
    return row ? mapThreadRow(row) : undefined
  }
  private resolveThreadId(driver: AgentId, idOrNative: string) { return this.resolveThread(driver, idOrNative)?.id ?? threadKey(driver, idOrNative) }
  private clearNativeConflicts(driver: AgentId, nativeSessionId: string, excludeId: string) {
    this.q("DELETE FROM threads WHERE driver = ? AND native_session_id = ? AND deleted = 1 AND id != ?").run(driver, nativeSessionId, excludeId)
    this.q("UPDATE threads SET native_session_id = NULL WHERE driver = ? AND native_session_id = ? AND deleted = 0 AND id != ?").run(driver, nativeSessionId, excludeId)
  }

  private tableColumns(table: string) { return new Set(this.q<{ name: string }>(`PRAGMA table_info(${table})`).all().map((c) => c.name)) }

  // An older Comet that opens this file writes its own version back, so the version does not say which columns exist.
  private addColumns() {
    this.db.transaction(() => {
      const threads = this.tableColumns("threads")
      if (threads.size) for (const name of ["parent_thread_id", "task_json"]) if (!threads.has(name)) this.db.exec(`ALTER TABLE threads ADD COLUMN ${name} TEXT`)
      const queue = this.tableColumns("queue")
      if (queue.size && !queue.has("client_id")) this.db.exec("ALTER TABLE queue ADD COLUMN client_id TEXT")
    }).immediate()
  }

  // Version 4 kept the results in the task's row. An older Comet that opens this file writes them there again.
  private moveTaskResults() {
    this.db.transaction(() => {
      for (const { id, task_json } of this.q<{ id: string; task_json: string }>("SELECT id, task_json FROM threads WHERE task_json LIKE '%\"result\"%' OR task_json LIKE '%\"earlier\"%'").all()) {
        const old = parseJson<StoredTask & { readonly result?: StoredTaskResult; readonly earlier?: readonly StoredTaskResult[] }>(task_json)
        if (!old) continue
        const { result, earlier = [], ...task } = old
        for (const run of result ? [...earlier, result] : earlier) this.q("INSERT OR IGNORE INTO task_runs (thread_id, run, status, summary, output_json, stopped_by, delivered, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, ...taskRunValues(run))
        this.q("UPDATE threads SET task_json = ? WHERE id = ?").run(JSON.stringify(task), id)
      }
    }).immediate()
  }

  // Version 6 kept no start time of a run. The message that began it has one. A run without such a message counts as no time.
  private dateTasks() {
    this.db.transaction(() => {
      for (const { id, task_json } of this.q<{ id: string; task_json: string }>("SELECT id, task_json FROM threads WHERE task_json NOT LIKE '%\"startedAt\"%'").all()) {
        const task = parseJson<Omit<StoredTask, "startedAt">>(task_json)
        if (!task) continue
        const { startedAt } = this.q<{ startedAt: number }>(`
          SELECT COALESCE(
            (SELECT MIN(payload_json ->> 'at') FROM items WHERE thread_id = ?1 AND kind = 'user' AND payload_json ->> 'at' >= COALESCE((SELECT MAX(at) FROM task_runs WHERE thread_id = ?1 AND run < ?2), 0)),
            (SELECT at FROM task_runs WHERE thread_id = ?1 AND run = ?2), updated_at) AS startedAt
          FROM threads WHERE id = ?1
        `).get(id, task.run)!
        this.q("UPDATE threads SET task_json = ? WHERE id = ?").run(JSON.stringify({ ...task, startedAt }), id)
      }
    }).immediate()
  }

  private migrateV1ToV2() {
    const cols = this.tableColumns("threads")
    const col = (name: string, fallback = "NULL") => (cols.has(name) ? name : fallback)
    const handoffExpr = col("handoff_json", "CASE WHEN handoff_from IS NOT NULL AND handoff_from != '' THEN json_object('from', handoff_from) ELSE NULL END")
    this.db.exec("PRAGMA foreign_keys = OFF;")
    try {
      // Renaming the table instead would point the other tables' foreign keys at the old one, except in Apple's build of SQLite.
      this.tx(() => this.db.exec(`
        CREATE TEMP TABLE threads_v1 AS SELECT * FROM threads; DROP TABLE threads; ${THREADS_DDL}
        INSERT INTO threads (${THREAD_COLS})
        SELECT id, project, origin_project, driver, native_session_id, title, branch, ${col("plugin_key")}, forked_from, handoff_from, ${handoffExpr}, ${col("rewind_json")}, moved_at_msg_id, thread_start_sha, turn_from_sha, turn_to_sha, context_json, ${col("replay_reason")}, ${col("parent_thread_id")}, ${col("task_json")}, updated_at, deleted FROM threads_v1;
        DROP TABLE threads_v1;
      `))
    } finally { this.db.exec("PRAGMA foreign_keys = ON;") }
  }

  createThread(opts: CreateThreadOptions): string {
    this.assertOpen()
    const id = opts.id ?? newThreadId()
    this.tx(() => {
      if (opts.agent && opts.nativeSessionId) this.clearNativeConflicts(opts.agent, opts.nativeSessionId, id)
      this.q(`INSERT INTO threads (${THREAD_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(
        id, opts.project, opts.originProject ?? opts.project, opts.agent ?? null, opts.nativeSessionId ?? null, opts.title ?? "", opts.branch ?? null,
        opts.pluginKey ?? null, opts.forkedFrom ?? null, opts.handoff?.from ?? null, opts.handoff ? JSON.stringify(opts.handoff) : null,
        opts.rewind ? JSON.stringify(opts.rewind) : null, opts.movedAt ?? null, opts.threadStart ?? null, opts.turnFrom ?? null,
        opts.turnTo ?? null, opts.context ? JSON.stringify(opts.context) : null, opts.replayReason ?? null,
        opts.parentThreadId ?? null, opts.task ? JSON.stringify(opts.task) : null, opts.updatedAt ?? Date.now(),
      )
    })
    return id
  }

  getThreadById = (threadId: string) => this.rowMeta("SELECT * FROM threads WHERE id = ? AND deleted = 0", threadId)
  findByNative = (driver: AgentId, nativeSessionId: string) => this.rowMeta("SELECT * FROM threads WHERE driver = ? AND native_session_id = ? AND deleted = 0", driver, nativeSessionId)
  /** The threads of the native sessions that have one, by their `threadKey`. */
  findByNatives(refs: readonly { readonly agent: AgentId; readonly nativeSessionId: string }[]): Map<string, MirroredThreadMeta> {
    if (this.closed || !refs.length) return new Map()
    // One JSON parameter holds every ref, so no list is too long for SQLite's limit on parameters. CROSS JOIN keeps the refs as the outer loop, so each is an index lookup.
    const rows = this.q<ThreadRow>("SELECT t.* FROM json_each(?) ref CROSS JOIN threads t WHERE t.driver = ref.value ->> 0 AND t.native_session_id = ref.value ->> 1 AND t.deleted = 0").all(JSON.stringify(refs.map(({ agent, nativeSessionId }) => [agent, nativeSessionId])))
    return new Map(rows.map((row) => [threadKey(row.driver as AgentId, row.native_session_id as string), mapThreadRow(row)]))
  }
  /** The `threadKey` of every task's native session. */
  taskNativeRefs(): Set<string> {
    if (this.closed) return new Set()
    const rows = this.q<{ driver: AgentId; native_session_id: string }>("SELECT driver, native_session_id FROM threads WHERE parent_thread_id IS NOT NULL AND deleted = 0 AND driver IS NOT NULL AND native_session_id IS NOT NULL").all()
    return new Set(rows.map((row) => threadKey(row.driver, row.native_session_id)))
  }
  resolveThread = (driver: AgentId, idOrNative: string) => this.getThreadById(idOrNative) ?? this.findByNative(driver, idOrNative)

  private touchExisting(id: string, project: string, origin: string, title: string, updatedAt: number) {
    this.q(`UPDATE threads SET project = CASE WHEN project = '' THEN ? ELSE project END, origin_project = CASE WHEN origin_project = '' THEN ? ELSE origin_project END, title = CASE WHEN title = '' AND ? != '' THEN ? ELSE title END, updated_at = MAX(updated_at, ?) WHERE id = ?`).run(project, origin, title, title, updatedAt, id)
  }

  ensureByNative(driver: AgentId, nativeSessionId: string, project: string, extra: { readonly title?: string; readonly updatedAt?: number; readonly originProject?: string } = {}): string {
    this.assertOpen()
    const existing = this.findByNative(driver, nativeSessionId), origin = extra.originProject ?? project
    if (existing) { this.touchExisting(existing.id, project, origin, extra.title ?? "", extra.updatedAt ?? Date.now()); return existing.id }
    return this.createThread({ project, originProject: origin, agent: driver, nativeSessionId, title: extra.title, updatedAt: extra.updatedAt })
  }

  updateThreadById(threadId: string, patch: UpdateThreadPatch) {
    if (this.closed) return
    const sets: string[] = [], params: (string | number | null)[] = []
    let touch = false
    for (const [key, col, flags = 0] of PATCH_COLS) {
      if (!(key in patch)) continue
      const val = patch[key]
      if ((flags & 1) && val === undefined) continue
      sets.push(`${col} = ?`)
      params.push(flags & 2 ? (val ? JSON.stringify(val) : null) : ((val as string | null | undefined) ?? null))
      if (key === "handoff") { sets.push("handoff_from = ?"); params.push((val as StoredHandoff | null | undefined)?.from ?? null) }
      if (flags & 4) touch = true
    }
    if (patch.updatedAt !== undefined) { sets.push("updated_at = ?"); params.push(patch.updatedAt) }
    else if (touch) { sets.push("updated_at = ?"); params.push(Date.now()) }
    if (!sets.length) return
    if (sets.length === 1 && sets[0] === "context_json = ?") return void this.q("UPDATE threads SET context_json = ? WHERE id = ? AND deleted = 0").run(params[0]!, threadId)
    this.withStmt(`UPDATE threads SET ${sets.join(", ")} WHERE id = ? AND deleted = 0`, (stmt) => stmt.run(...params, threadId))
  }

  bindNativeSession(threadId: string, driver: AgentId, nativeSessionId: string, project = "") {
    if (this.closed) return
    this.tx(() => {
      this.clearNativeConflicts(driver, nativeSessionId, threadId)
      this.q(`UPDATE threads SET driver = ?, native_session_id = ?, project = CASE WHEN project = '' AND ? != '' THEN ? ELSE project END, origin_project = CASE WHEN origin_project = '' AND ? != '' THEN ? ELSE origin_project END, replay_reason = NULL, updated_at = ? WHERE id = ? AND deleted = 0`).run(driver, nativeSessionId, project, project, project, project, Date.now(), threadId)
    })
  }

  ensureThread(driver: AgentId, sessionId: string, project: string, extra: { readonly title?: string; readonly updatedAt?: number; readonly originProject?: string } = {}): string {
    this.assertOpen()
    const existing = this.resolveThread(driver, sessionId), now = extra.updatedAt ?? Date.now(), title = extra.title ?? "", origin = extra.originProject ?? project
    if (existing) { this.touchExisting(existing.id, project, origin, title, now); return existing.id }
    const id = threadKey(driver, sessionId)
    this.q("DELETE FROM threads WHERE driver = ? AND native_session_id = ? AND deleted = 1 AND id != ?").run(driver, sessionId, id)
    this.q(`INSERT INTO threads (id, project, origin_project, driver, native_session_id, title, updated_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT(id) DO UPDATE SET deleted = 0, title = CASE WHEN threads.title = '' AND excluded.title != '' THEN excluded.title ELSE threads.title END, updated_at = MAX(threads.updated_at, excluded.updated_at)`).run(id, project, origin, driver, sessionId, title, now)
    return id
  }

  isDeleted = (driver: AgentId, sessionId: string) =>
    !this.closed && this.q<{ deleted: number }>("SELECT deleted FROM threads WHERE (id = ? OR (driver = ? AND native_session_id = ?)) AND deleted = 1 LIMIT 1").get(threadKey(driver, sessionId), driver, sessionId)?.deleted === 1

  list(driver: AgentId, dir: string): ListedThread[] {
    if (this.closed) return []
    return this.q<{ id: string; native_session_id: string | null; title: string; branch: string | null; origin_project: string; updated_at: number }>(
      `SELECT id, native_session_id, title, branch, origin_project, updated_at FROM threads WHERE driver = ? AND project = ? AND deleted = 0 AND ${NOT_A_TASK} AND (native_session_id IS NOT NULL OR replay_reason IS NOT NULL) ORDER BY updated_at DESC`,
    ).all(driver, dir).map((r) => ({ id: r.native_session_id ?? r.id, title: r.title, ...(r.branch ? { branch: r.branch } : {}), dir: r.origin_project, updatedAt: r.updated_at }))
  }

  listInFolders(folders: readonly string[]): MirroredThreadMeta[] {
    if (this.closed || !folders.length) return []
    const ph = placeholders(folders)
    return this.withStmt<ThreadRow, MirroredThreadMeta[]>(
      `SELECT * FROM threads WHERE deleted = 0 AND ${NOT_A_TASK} AND driver IS NOT NULL AND (native_session_id IS NOT NULL OR replay_reason IS NOT NULL) AND (project IN (${ph}) OR origin_project IN (${ph})) ORDER BY updated_at DESC`,
      (stmt) => stmt.all(...folders, ...folders).map(mapThreadRow),
    )
  }

  // The tasks of a thread, newest first.
  listTasks(threadId: string): MirroredThreadMeta[] {
    if (this.closed) return []
    return this.q<ThreadRow>("SELECT * FROM threads WHERE parent_thread_id = ? AND deleted = 0 ORDER BY updated_at DESC, rowid DESC").all(threadId).map(mapThreadRow)
  }

  // A thread whose row changes takes its tasks along, so one row owns each task. `earlier` moves only the tasks older than the row they leave.
  moveTasks(from: string, to: string, { earlier = false } = {}) {
    if (this.closed) return
    if (earlier) this.q("UPDATE threads SET parent_thread_id = ?1 WHERE parent_thread_id = ?2 AND deleted = 0 AND rowid < (SELECT rowid FROM threads WHERE id = ?2)").run(to, from)
    else this.q("UPDATE threads SET parent_thread_id = ? WHERE parent_thread_id = ? AND deleted = 0").run(to, from)
  }

  // The tasks that go when the thread's row does: its own and theirs, deepest first.
  tasksUnder(threadId: string): MirroredThreadMeta[] {
    if (this.closed) return []
    return this.q<ThreadRow>(`
      WITH RECURSIVE under(id, depth) AS (SELECT id, 1 FROM threads WHERE parent_thread_id = ? AND deleted = 0 UNION ALL SELECT t.id, under.depth + 1 FROM threads t JOIN under ON t.parent_thread_id = under.id WHERE t.deleted = 0)
      SELECT t.* FROM under JOIN threads t ON t.id = under.id ORDER BY under.depth DESC
    `).all(threadId).map(mapThreadRow)
  }

  // A task deleted while it ran must leave no result behind.
  saveTaskRun(threadId: string, result: StoredTaskResult) {
    if (!this.closed) this.q("INSERT OR REPLACE INTO task_runs (thread_id, run, status, summary, output_json, stopped_by, delivered, at) SELECT id, ?, ?, ?, ?, ?, ?, ? FROM threads WHERE id = ? AND deleted = 0").run(...taskRunValues(result), threadId)
  }
  getTaskRun(threadId: string, run: number): StoredTaskResult | undefined {
    const row = this.closed ? null : this.q<TaskRunRow>("SELECT * FROM task_runs WHERE thread_id = ? AND run = ?").get(threadId, run)
    return row ? mapTaskRun(row) : undefined
  }
  listTaskRuns = (threadId: string): StoredTaskResult[] => (this.closed ? [] : this.q<TaskRunRow>("SELECT * FROM task_runs WHERE thread_id = ? ORDER BY run ASC").all(threadId).map(mapTaskRun))
  markTaskRunDelivered(threadId: string, run: number, delivered = true) {
    if (!this.closed) this.q("UPDATE task_runs SET delivered = ? WHERE thread_id = ? AND run = ?").run(delivered ? 1 : 0, threadId, run)
  }
  latestTaskRuns(threadIds: readonly string[]): Map<string, StoredTaskResult> {
    if (this.closed || !threadIds.length) return new Map()
    return this.withStmt<TaskRunRow, Map<string, StoredTaskResult>>(
      `SELECT * FROM task_runs JOIN (SELECT thread_id, MAX(run) AS run FROM task_runs WHERE thread_id IN (${placeholders(threadIds)}) GROUP BY thread_id) USING (thread_id, run)`,
      (stmt) => new Map(stmt.all(...threadIds).map((row) => [row.thread_id, mapTaskRun(row)])),
    )
  }
  taskWork(threadIds: readonly string[]): Map<string, TaskWork> {
    if (this.closed || !threadIds.length) return new Map()
    return this.withStmt<TaskWork & { readonly id: string }, Map<string, TaskWork>>(`
      SELECT t.id, r.status, substr(ltrim(r.summary, char(9, 10, 13, 32)), 1, ${SUMMARY_START}) AS summary, r.at, (SELECT COUNT(*) FROM items WHERE thread_id = t.id AND kind = 'tool') AS toolUses
      FROM threads t LEFT JOIN task_runs r ON r.thread_id = t.id AND r.run = t.task_json ->> 'run' WHERE t.id IN (${placeholders(threadIds)})
    `, (stmt) => new Map(stmt.all(...threadIds).map(({ id, ...work }) => [id, work])))
  }
  // Leaves out the summaries and outputs, which can be large and many.
  undeliveredTaskRuns(threadIds: readonly string[]): Map<string, Pick<StoredTaskResult, "run" | "status">[]> {
    if (this.closed || !threadIds.length) return new Map()
    const rows = this.withStmt<TaskRunRow, TaskRunRow[]>(`SELECT thread_id, run, status FROM task_runs WHERE thread_id IN (${placeholders(threadIds)}) AND delivered = 0 ORDER BY run ASC`, (stmt) => stmt.all(...threadIds))
    const byThread = new Map<string, Pick<StoredTaskResult, "run" | "status">[]>()
    for (const { thread_id, run, status } of rows) byThread.set(thread_id, [...(byThread.get(thread_id) ?? []), { run, status }])
    return byThread
  }

  hasItemsById = (threadId: string) => !this.closed && this.q("SELECT 1 FROM items WHERE thread_id = ? LIMIT 1").get(threadId) !== null
  hasMessageById = (threadId: string, messageId: string) => !this.closed && this.q("SELECT 1 FROM items WHERE thread_id = ? AND id = ? AND kind = 'user' LIMIT 1").get(threadId, messageId) !== null
  getItemsById = (threadId: string): ThreadItem[] =>
    this.closed ? [] : this.q<{ payload_json: string }>("SELECT payload_json FROM items WHERE thread_id = ? ORDER BY seq ASC").all(threadId).map((r) => this.blobs.hydrateItem(JSON.parse(r.payload_json) as StoredThreadItem))
  /** Tells one state of a thread's items from the next. An item that changes in place, as a running turn's do, is no new state. */
  itemsVersion = (threadId: string) =>
    this.closed ? undefined : this.q<{ version: string }>("SELECT COUNT(*) || ' ' || (SELECT id FROM items WHERE thread_id = ?1 ORDER BY seq DESC LIMIT 1) AS version FROM items WHERE thread_id = ?1").get(threadId)?.version
  /** The time of the newest message or reply, the only items that carry one. */
  lastItemAt = (threadId: string) =>
    this.closed ? undefined : this.q<{ at: number }>("SELECT payload_json ->> 'at' AS at FROM items WHERE thread_id = ? AND kind IN ('user', 'text') AND payload_json ->> 'at' IS NOT NULL ORDER BY seq DESC LIMIT 1").get(threadId)?.at
  // The items above `beforeId`, newest first, so a reader stops once it has enough. Undefined if the thread has no such item.
  itemsBefore(threadId: string, beforeId: string): Iterable<ThreadItem> | undefined {
    const at = this.closed ? null : this.q<{ seq: number }>("SELECT seq FROM items WHERE thread_id = ? AND id = ?").get(threadId, beforeId)
    if (!at) return undefined
    const older = this.itemsNewestFirst(threadId, at.seq)
    return (function* () { for (const { item } of older) yield item })()
  }
  *itemsNewestFirst(threadId: string, beforeSeq?: number): Generator<{ readonly position: number; readonly item: ThreadItem }> {
    if (this.closed) return
    const stmt = this.db.prepare<{ seq: number; payload_json: string }, (string | number)[]>(`SELECT seq, payload_json FROM items WHERE thread_id = ?${beforeSeq === undefined ? "" : " AND seq < ?"} ORDER BY seq DESC`)
    try {
      for (const row of stmt.iterate(threadId, ...(beforeSeq === undefined ? [] : [beforeSeq]))) yield { position: row.seq, item: this.blobs.hydrateItem(JSON.parse(row.payload_json) as StoredThreadItem) }
    } finally { stmt.finalize() }
  }
  upsertItemById = (threadId: string, item: ThreadItem, turnId?: string) => { if (!this.closed && !UNSAVED.has(item.type)) this.writeItemTx(threadId, item, turnId) }

  removeItemsById(threadId: string, ids: readonly string[]) {
    if (this.closed || !ids.length) return
    this.tx(() => {
      for (const id of ids) this.q("DELETE FROM items WHERE thread_id = ? AND id = ?").run(threadId, id)
      this.q("UPDATE threads SET updated_at = ? WHERE id = ?").run(Date.now(), threadId)
    })
  }

  importItemsById(threadId: string, items: readonly ThreadItem[], title?: string, updatedAt?: number) {
    if (!this.closed && !this.hasItemsById(threadId)) this.tx(() => this.insertImportedItemsForId(threadId, items, title, updatedAt))
  }

  private insertImportedItemsForId(threadId: string, items: readonly ThreadItem[], title?: string, updatedAt?: number) {
    const firstUser = items.find((i): i is Extract<ThreadItem, { type: "user" }> => i.type === "user"), cleaned = firstUser ? unwrapUserItem(firstUser) : undefined
    const resolvedTitle = title ?? (cleaned?.type === "user" ? firstLine(cleaned.text) : "")
    if (resolvedTitle || updatedAt !== undefined) this.q("UPDATE threads SET title = CASE WHEN title = '' AND ? != '' THEN ? ELSE title END, updated_at = MAX(updated_at, ?) WHERE id = ?").run(resolvedTitle, resolvedTitle, updatedAt ?? 0, threadId)
    this.insertImported(threadId, items, 1)
  }

  /** Adds items from the agent's own history after what the thread has. One it has already moves there too, so a turn read again keeps the agent's order. */
  appendItemsById(threadId: string, items: readonly ThreadItem[], updatedAt: number) {
    if (this.closed) return
    this.tx(() => {
      this.insertImported(threadId, items, this.q<{ next: number }>("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM items WHERE thread_id = ?").get(threadId)!.next)
      this.q("UPDATE threads SET updated_at = MAX(updated_at, ?) WHERE id = ?").run(updatedAt, threadId)
    })
  }
  /** Whether the message and all after it came from the agent's own history. Only an item of a session that Comet ran names its turn. */
  importedFrom = (threadId: string, messageId: string) => !this.closed && this.q("SELECT 1 FROM items WHERE thread_id = ?1 AND turn_id IS NOT NULL AND seq >= (SELECT seq FROM items WHERE thread_id = ?1 AND id = ?2) LIMIT 1").get(threadId, messageId) === null

  private insertImported(threadId: string, items: readonly ThreadItem[], from: number) {
    let seq = from
    for (const raw of items) {
      if (UNSAVED.has(raw.type)) continue
      const clean = unwrapUserItem(raw), { item: stored } = this.blobs.externalizeItem(clean)
      this.q("INSERT INTO items (thread_id, seq, id, turn_id, kind, payload_json) VALUES (?, ?, ?, NULL, ?, ?) ON CONFLICT(thread_id, id) DO UPDATE SET seq = excluded.seq, kind = excluded.kind, payload_json = excluded.payload_json").run(threadId, seq++, clean.id, clean.type, JSON.stringify(stored))
    }
  }

  private writeItemRow(threadId: string, raw: ThreadItem, turnId?: string) {
    const clean = unwrapUserItem(raw), { item: stored } = this.blobs.externalizeItem(clean), now = Date.now()
    this.q(`INSERT INTO items (thread_id, seq, id, turn_id, kind, payload_json) VALUES (?, COALESCE((SELECT seq FROM items WHERE thread_id = ? AND id = ?), (SELECT COALESCE(MAX(seq), 0) + 1 FROM items WHERE thread_id = ?)), ?, ?, ?, ?) ON CONFLICT(thread_id, id) DO UPDATE SET kind = excluded.kind, payload_json = excluded.payload_json, turn_id = COALESCE(excluded.turn_id, items.turn_id)`).run(threadId, threadId, clean.id, threadId, clean.id, turnId ?? null, clean.type, JSON.stringify(stored))
    const userTitle = clean.type === "user" ? firstLine(clean.text) : ""
    if (userTitle) this.q("UPDATE threads SET title = CASE WHEN title = '' THEN ? ELSE title END, updated_at = ? WHERE id = ?").run(userTitle, now, threadId)
    else this.q("UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId)
  }

  createFork(sourceThreadId: string, opts: { readonly agent: AgentId; readonly nativeSessionId?: string; readonly project: string; readonly title: string; readonly forkedFrom?: string; readonly upToMessageId?: string; readonly replayReason?: ReplayReason; readonly handoff?: StoredHandoff }): string {
    this.assertOpen()
    const forkId = this.createThread({ forkedFrom: sourceThreadId, ...opts, branch: this.getThreadById(sourceThreadId)?.branch })
    this.copyItemsById(sourceThreadId, forkId, opts.upToMessageId)
    return forkId
  }

  copyItemsById(fromId: string, toId: string, upToMessageId?: string) {
    if (this.closed) return
    let rows = this.q<{ seq: number; id: string; turn_id: string | null; kind: string; payload_json: string }>("SELECT seq, id, turn_id, kind, payload_json FROM items WHERE thread_id = ? ORDER BY seq ASC").all(fromId)
    if (upToMessageId !== undefined) {
      const start = rows.findIndex((r) => r.id === upToMessageId && r.kind === "user")
      if (start < 0) throw new Error("Comet could not find that message in the thread's transcript.")
      const end = rows.findIndex((r, i) => i > start && r.kind === "user" && (() => { const p = JSON.parse(r.payload_json) as StoredThreadItem; return p.type === "user" && !p.steered && !p.selfStarted })())
      rows = rows.slice(0, end < 0 ? rows.length : end)
    }
    if (!rows.length && upToMessageId === undefined) return
    const branch = this.q<{ branch: string | null }>("SELECT branch FROM threads WHERE id = ?").get(fromId)?.branch
    this.tx(() => {
      if (branch) this.q("UPDATE threads SET branch = COALESCE(branch, ?) WHERE id = ?").run(branch, toId)
      const kept = new Set<string>()
      let seq = 1
      for (const r of rows) {
        if (r.kind === "user") kept.add(r.id)
        this.q("INSERT OR REPLACE INTO items (thread_id, seq, id, turn_id, kind, payload_json) VALUES (?, ?, ?, ?, ?, ?)").run(toId, seq++, r.id, r.turn_id, r.kind, r.payload_json)
      }
      for (const r of this.q<{ message_id: string; result_id: string | null; project: string; files_json: string }>("SELECT message_id, result_id, project, files_json FROM turn_changes WHERE thread_id = ?").all(fromId))
        if (kept.has(r.message_id)) this.q("INSERT OR REPLACE INTO turn_changes (thread_id, message_id, result_id, project, ended_at, files_json) VALUES (?, ?, ?, ?, 0, ?)").run(toId, r.message_id, r.result_id, r.project, r.files_json)
      for (const r of this.q<{ message_id: string; project: string; pre_sha: string; post_sha: string | null }>("SELECT message_id, project, pre_sha, post_sha FROM turn_checkpoints WHERE thread_id = ?").all(fromId))
        if (kept.has(r.message_id)) this.q("INSERT OR REPLACE INTO turn_checkpoints (thread_id, message_id, project, pre_sha, post_sha) VALUES (?, ?, ?, ?, ?)").run(toId, r.message_id, r.project, r.pre_sha, r.post_sha)
    })
  }

  truncateFromById(threadId: string, messageId: string) {
    if (this.closed) return
    const target = this.q<{ seq: number }>("SELECT seq FROM items WHERE thread_id = ? AND id = ?").get(threadId, messageId)
    if (!target) return
    const sub = "SELECT id FROM items WHERE thread_id = ? AND seq >= ?"
    this.tx(() => {
      this.q(`DELETE FROM turn_changes WHERE thread_id = ? AND message_id IN (${sub})`).run(threadId, threadId, target.seq)
      this.q(`DELETE FROM turn_checkpoints WHERE thread_id = ? AND message_id IN (${sub})`).run(threadId, threadId, target.seq)
      this.q("DELETE FROM items WHERE thread_id = ? AND seq >= ?").run(threadId, target.seq)
      this.q("UPDATE threads SET updated_at = ? WHERE id = ?").run(Date.now(), threadId)
    })
  }

  deleteById(threadId: string) {
    if (this.closed) return
    this.tx(() => { for (const id of [...this.tasksUnder(threadId).map((t) => t.id), threadId]) this.deleteRow(id) })
  }

  private deleteRow(threadId: string) {
    const existing = this.q<{ driver: string | null; native_session_id: string | null }>("SELECT driver, native_session_id FROM threads WHERE id = ?").get(threadId)
    for (const table of ["keyed_threads", "items", "task_runs", "turn_changes", "turn_checkpoints"]) this.q(`DELETE FROM ${table} WHERE thread_id = ?`).run(threadId)
    for (const table of ["queue", "queue_state"]) this.q(`DELETE FROM ${table} WHERE owner_id = ?`).run(threadId)
    if (existing?.driver && existing.native_session_id) this.q("UPDATE threads SET deleted = 1, plugin_key = NULL, forked_from = NULL, handoff_from = NULL, handoff_json = NULL, rewind_json = NULL, replay_reason = NULL, parent_thread_id = NULL, task_json = NULL, updated_at = ? WHERE id = ?").run(Date.now(), threadId)
    else this.q("DELETE FROM threads WHERE id = ?").run(threadId)
  }

  saveTurnCheckpointById = (threadId: string, project: string, messageId: string, preSha: string, postSha?: string) => {
    if (!this.closed) this.q("INSERT INTO turn_checkpoints (thread_id, message_id, project, pre_sha, post_sha) VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_id, message_id) DO UPDATE SET pre_sha = COALESCE(turn_checkpoints.pre_sha, excluded.pre_sha), post_sha = COALESCE(excluded.post_sha, turn_checkpoints.post_sha)").run(threadId, messageId, project, preSha, postSha ?? null)
  }
  getTurnCheckpointById = (threadId: string, messageId: string) =>
    this.closed ? undefined : this.q<{ pre_sha: string }>("SELECT pre_sha FROM turn_checkpoints WHERE thread_id = ? AND message_id = ?").get(threadId, messageId)?.pre_sha

  allCheckpoints(): { readonly project: string; readonly commits: readonly string[] }[] {
    if (this.closed) return []
    const byProject = new Map<string, Set<string>>()
    const add = (project: string, ...shas: (string | null)[]) => { for (const sha of shas) if (project && sha) (byProject.get(project) ?? byProject.set(project, new Set()).get(project)!).add(sha) }
    for (const r of this.q<{ project: string; thread_start_sha: string | null; turn_from_sha: string | null; turn_to_sha: string | null }>("SELECT project, thread_start_sha, turn_from_sha, turn_to_sha FROM threads WHERE deleted = 0").all()) add(r.project, r.thread_start_sha, r.turn_from_sha, r.turn_to_sha)
    for (const r of this.q<{ project: string; pre_sha: string; post_sha: string | null }>("SELECT tc.project, tc.pre_sha, tc.post_sha FROM turn_checkpoints tc JOIN threads t ON t.id = tc.thread_id WHERE t.deleted = 0").all()) add(r.project, r.pre_sha, r.post_sha)
    return [...byProject].map(([project, commits]) => ({ project, commits: [...commits] }))
  }

  saveTurnChangesById = (threadId: string, project: string, messageId: string, files: readonly ChangedFile[], endedAt: number, resultId?: string) => {
    if (!this.closed && files.length) this.q("INSERT INTO turn_changes (thread_id, message_id, result_id, project, ended_at, files_json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(thread_id, message_id) DO UPDATE SET result_id = COALESCE(excluded.result_id, turn_changes.result_id), project = excluded.project, ended_at = excluded.ended_at, files_json = excluded.files_json").run(threadId, messageId, resultId ?? null, project, endedAt, JSON.stringify(files))
  }

  getTurnChangesById(threadId: string) {
    const byMessage: Record<string, readonly ChangedFile[]> = {}, byResult: Record<string, { readonly messageId: string; readonly files: readonly ChangedFile[] }> = {}, endedAtByMessage: Record<string, number> = {}
    if (!this.closed) {
      for (const r of this.q<{ message_id: string; result_id: string | null; ended_at: number; files_json: string }>("SELECT message_id, result_id, ended_at, files_json FROM turn_changes WHERE thread_id = ?").all(threadId)) {
        const files = JSON.parse(r.files_json) as readonly ChangedFile[]
        byMessage[r.message_id] = files
        if (r.ended_at > 0) endedAtByMessage[r.message_id] = r.ended_at
        if (r.result_id) byResult[r.result_id] = { messageId: r.message_id, files }
      }
    }
    return { byMessage, byResult, endedAtByMessage }
  }

  changedByOthers(folders: readonly string[], excludeThreadId: string | undefined, since: number, ownFiles?: ReadonlySet<string>, excludeMessageIds?: ReadonlySet<string>): string[] {
    if (this.closed || !folders.length || (ownFiles !== undefined && !ownFiles.size)) return []
    const rows = this.withStmt<{ thread_id: string; message_id: string; files_json: string }, { thread_id: string; message_id: string; files_json: string }[]>(
      `SELECT thread_id, message_id, files_json FROM turn_changes WHERE project IN (${placeholders(folders)}) AND ended_at > ?`, (stmt) => stmt.all(...folders, since),
    )
    const theirs = new Set<string>()
    for (const r of rows) {
      if ((excludeThreadId && r.thread_id === excludeThreadId) || excludeMessageIds?.has(r.message_id)) continue
      for (const file of JSON.parse(r.files_json) as readonly ChangedFile[]) if (!ownFiles || ownFiles.has(file.path)) theirs.add(file.path)
    }
    return [...theirs]
  }

  private hasQueueRows = (ownerId: string) => this.q("SELECT 1 FROM queue WHERE owner_id = ? LIMIT 1").get(ownerId) !== null

  private writeQueueState(ownerId: string, held: boolean): boolean {
    const existing = this.q<{ held: number }>("SELECT held FROM queue_state WHERE owner_id = ?").get(ownerId)
    if (!this.hasQueueRows(ownerId)) { if (!existing) return false; this.q("DELETE FROM queue_state WHERE owner_id = ?").run(ownerId); return true }
    const next = held ? 1 : 0
    if (existing?.held === next) return false
    this.q("INSERT INTO queue_state (owner_id, held) VALUES (?, ?) ON CONFLICT(owner_id) DO UPDATE SET held = excluded.held").run(ownerId, next)
    return true
  }

  getQueue(ownerId: string): { readonly messages: StoredQueueMessage[]; readonly held: boolean } {
    if (this.closed) return { messages: [], held: false }
    const rows = this.q<{ id: string; text: string; blobs_json: string; new_worktree: number; client_id: string | null }>("SELECT id, text, blobs_json, new_worktree, client_id FROM queue WHERE owner_id = ? ORDER BY seq ASC").all(ownerId)
    const held = this.q<{ held: number }>("SELECT held FROM queue_state WHERE owner_id = ?").get(ownerId)?.held === 1
    const messages = rows.map((r): StoredQueueMessage => {
      const refs = JSON.parse(r.blobs_json) as readonly BlobRef[], images = refs.length ? this.blobs.hydrate(refs) : []
      return { id: r.id, text: r.text, ...(images.length ? { images } : {}), ...(r.new_worktree ? { newWorktree: true } : {}), ...(r.client_id ? { clientId: r.client_id } : {}) }
    })
    return { messages, held: held && messages.length > 0 }
  }

  setQueue(ownerId: string, messages: readonly StoredQueueMessage[], held: boolean) {
    if (this.closed) return
    this.tx(() => {
      this.q("DELETE FROM queue WHERE owner_id = ?").run(ownerId)
      let seq = 1
      for (const m of messages) this.q("INSERT INTO queue (owner_id, seq, id, text, blobs_json, new_worktree, client_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run(ownerId, seq++, m.id, m.text, JSON.stringify(m.images?.length ? this.blobs.externalize(m.images) : []), m.newWorktree ? 1 : 0, m.clientId ?? null)
      this.writeQueueState(ownerId, held)
    })
  }

  isQueueHeld = (ownerId: string) => !this.closed && this.q("SELECT 1 FROM queue_state s WHERE s.owner_id = ? AND s.held = 1 AND EXISTS(SELECT 1 FROM queue q WHERE q.owner_id = s.owner_id)").get(ownerId) !== null
  hasQueueItem = (ownerId: string, id: string) => !this.closed && this.q("SELECT 1 FROM queue WHERE owner_id = ? AND id = ? LIMIT 1").get(ownerId, id) !== null
  setQueueHeld = (ownerId: string, held: boolean) => (this.closed ? false : this.tx(() => this.writeQueueState(ownerId, held)))
  clearQueueWorktreeFlag = (ownerId: string) => { if (!this.closed) this.q("UPDATE queue SET new_worktree = 0 WHERE owner_id = ? AND new_worktree != 0").run(ownerId) }
  deleteQueue = (ownerId: string) => (this.closed ? false : this.tx(() => this.q("DELETE FROM queue WHERE owner_id = ?").run(ownerId).changes > 0 || this.q("DELETE FROM queue_state WHERE owner_id = ?").run(ownerId).changes > 0))

  removeQueueItem(ownerId: string, id: string): "missing" | "empty" | "updated" {
    if (this.closed) return "missing"
    return this.tx(() => {
      if (this.q("DELETE FROM queue WHERE owner_id = ? AND id = ?").run(ownerId, id).changes === 0) return "missing"
      if (this.hasQueueRows(ownerId)) return "updated"
      this.q("DELETE FROM queue_state WHERE owner_id = ?").run(ownerId)
      return "empty"
    })
  }

  /** Adds the messages of one queue after those of another, which is then held if either was. */
  moveQueue(fromOwnerId: string, toOwnerId: string) {
    if (this.closed || fromOwnerId === toOwnerId) return
    this.tx(() => {
      const held = this.isQueueHeld(fromOwnerId) || this.isQueueHeld(toOwnerId)
      this.q("UPDATE OR REPLACE queue SET owner_id = ?1, seq = seq + (SELECT COALESCE(MAX(seq), 0) FROM queue WHERE owner_id = ?1) WHERE owner_id = ?2").run(toOwnerId, fromOwnerId)
      this.q("DELETE FROM queue_state WHERE owner_id = ?").run(fromOwnerId)
      this.writeQueueState(toOwnerId, held)
    })
  }

  holdQueues(ownerIds: readonly string[]) {
    if (this.closed || !ownerIds.length || !this.q("SELECT 1 FROM queue LIMIT 1").get()) return
    this.withStmt(`INSERT OR REPLACE INTO queue_state (owner_id, held) SELECT DISTINCT owner_id, 1 FROM queue WHERE owner_id IN (${placeholders(ownerIds)})`, (stmt) => stmt.run(...ownerIds))
  }

  setKeyedThread(project: string, pluginKey: string, threadId: string) {
    if (!this.closed) this.tx(() => { this.q("UPDATE threads SET plugin_key = ? WHERE id = ?").run(pluginKey, threadId); this.q("INSERT OR REPLACE INTO keyed_threads (project, plugin_key, thread_id) VALUES (?, ?, ?)").run(project, pluginKey, threadId) })
  }
  getKeyedThread = (project: string, pluginKey: string) => this.rowMeta("SELECT t.* FROM keyed_threads k JOIN threads t ON t.id = k.thread_id WHERE k.project = ? AND k.plugin_key = ? AND t.deleted = 0", project, pluginKey)
  takeKeyedThread(project: string, pluginKey: string) {
    const found = this.getKeyedThread(project, pluginKey)
    if (found) this.q("DELETE FROM keyed_threads WHERE project = ? AND plugin_key = ?").run(project, pluginKey)
    return found
  }
  listKeyedThreads = () =>
    this.closed ? [] : this.q<ThreadRow>("SELECT t.*, k.project AS k_project, k.plugin_key AS k_plugin_key FROM keyed_threads k JOIN threads t ON t.id = k.thread_id WHERE t.deleted = 0").all().map((row) => ({ project: row.k_project as string, pluginKey: row.k_plugin_key as string, thread: mapThreadRow(row) }))

  // Legacy (driver, sessionId) compatibility shims used by ThreadMirror and unit tests.
  history = (driver: AgentId, sessionId: string) => this.getItemsById(this.resolveThreadId(driver, sessionId))
  getItems = this.history
  getThread = (driver: AgentId, sessionId: string) => this.resolveThread(driver, sessionId)
  hasItems = (driver: AgentId, sessionId: string) => !this.closed && this.hasItemsById(this.resolveThreadId(driver, sessionId))
  upsertItem = (driver: AgentId, sessionId: string, project: string, item: ThreadItem, turnId?: string) => { if (!this.closed && !UNSAVED.has(item.type)) this.tx(() => this.writeItemRow(this.ensureThread(driver, sessionId, project), item, turnId)) }
  importItems = (driver: AgentId, sessionId: string, project: string, items: readonly ThreadItem[], title?: string, updatedAt?: number) => {
    if (!this.closed && !this.hasItems(driver, sessionId)) this.tx(() => this.insertImportedItemsForId(this.ensureThread(driver, sessionId, project, { ...(title ? { title } : {}), ...(updatedAt !== undefined ? { updatedAt } : {}) }), items, title, updatedAt))
  }
  copyItems = (fromDriver: AgentId, fromSessionId: string, toDriver: AgentId, toSessionId: string, project: string, upToMessageId?: string) => {
    if (this.closed) return
    const fromId = this.resolveThreadId(fromDriver, fromSessionId)
    if (this.hasItemsById(fromId) || upToMessageId !== undefined) this.copyItemsById(fromId, this.ensureThread(toDriver, toSessionId, project), upToMessageId)
  }
  truncateFrom = (driver: AgentId, sessionId: string, messageId: string) => this.truncateFromById(this.resolveThreadId(driver, sessionId), messageId)
  setReplayReason = (driver: AgentId, sessionId: string, reason: ReplayReason | undefined) => { if (!this.closed) this.q("UPDATE threads SET replay_reason = ?, updated_at = ? WHERE id = ?").run(reason ?? null, Date.now(), this.resolveThreadId(driver, sessionId)) }
  moveThread = (driver: AgentId, sessionId: string, project: string, movedAt?: string) => { if (!this.closed) this.q("UPDATE threads SET project = ?, moved_at_msg_id = COALESCE(?, moved_at_msg_id), updated_at = ? WHERE id = ?").run(project, movedAt ?? null, Date.now(), this.ensureThread(driver, sessionId, project)) }
  setCheckpoints = (driver: AgentId, sessionId: string, project: string, cp: { readonly threadStart?: string; readonly turnFrom?: string; readonly turnTo?: string; readonly branch?: string }) => {
    if (!this.closed) this.q("UPDATE threads SET thread_start_sha = COALESCE(?, thread_start_sha), turn_from_sha = COALESCE(?, turn_from_sha), turn_to_sha = COALESCE(?, turn_to_sha), branch = COALESCE(?, branch), updated_at = ? WHERE id = ?").run(cp.threadStart ?? null, cp.turnFrom ?? null, cp.turnTo ?? null, cp.branch ?? null, Date.now(), this.ensureThread(driver, sessionId, project))
  }
  saveTurnCheckpoint = (driver: AgentId, sessionId: string, project: string, messageId: string, preSha: string, postSha?: string) => { if (!this.closed) this.saveTurnCheckpointById(this.ensureThread(driver, sessionId, project), project, messageId, preSha, postSha) }
  getTurnCheckpoint = (driver: AgentId, sessionId: string, messageId: string) => this.getTurnCheckpointById(this.resolveThreadId(driver, sessionId), messageId)
  saveTurnChanges = (driver: AgentId, sessionId: string, project: string, messageId: string, files: readonly ChangedFile[], endedAt: number, resultId?: string) => { if (!this.closed && files.length) this.saveTurnChangesById(this.ensureThread(driver, sessionId, project), project, messageId, files, endedAt, resultId) }
  getTurnChanges = (driver: AgentId, sessionId: string) => this.getTurnChangesById(this.resolveThreadId(driver, sessionId))
  holdAllQueues = () => { if (!this.closed) this.q("INSERT OR REPLACE INTO queue_state (owner_id, held) SELECT DISTINCT owner_id, 1 FROM queue").run() }

  recorder(driver: AgentId, dir: string, options: DriverSessionConfig): SessionMirror | undefined {
    if (options.ephemeral) return undefined
    const fixedThreadId = options.threadId, buffered: ThreadEvent[] = []
    const streaming = new Map<string, { text: string }>(), streamingThoughts = new Map<string, { text: string; label?: string; dirty: boolean }>()
    let sessionId = options.resume, lost = false, turnId: string | undefined
    const activeThreadId = () => fixedThreadId ?? (sessionId ? this.ensureThread(driver, sessionId, dir) : undefined)
    const flushStreaming = () => {
      const threadId = activeThreadId()
      if (!threadId || (!streaming.size && !streamingThoughts.size)) return
      const entries = [...streaming], thoughts = [...streamingThoughts].filter(([, e]) => e.dirty)
      streaming.clear(); streamingThoughts.clear()
      if (!entries.length && !thoughts.length) return
      this.tx(() => {
        for (const [id, e] of entries) this.writeItemRow(threadId, { type: "text", id, text: e.text, done: true }, turnId)
        for (const [id, e] of thoughts) this.writeItemRow(threadId, { type: "thinking", id, text: e.text, kind: "thought", label: e.label ?? thoughtLine(e.text) }, turnId)
      })
    }
    const applyEvent = (event: ThreadEvent) => {
      const threadId = activeThreadId()
      if (!threadId) return
      if (event.kind === "text.delta") { const e = streaming.get(event.id); if (e) e.text += event.delta; else streaming.set(event.id, { text: event.delta }) }
      else if (event.kind === "thought.delta") {
        const e = streamingThoughts.get(event.id)
        if (e) { e.text += event.delta; if (event.label !== undefined) e.label = event.label; e.dirty = true }
        else streamingThoughts.set(event.id, { text: event.delta, ...(event.label !== undefined ? { label: event.label } : {}), dirty: true })
      } else if (event.kind === "context") this.updateThreadById(threadId, { context: event.reading })
      else if (event.kind === "status") { if (!event.busy) { flushStreaming(); turnId = undefined } }
      else if (event.kind === "items.remove") { for (const id of event.ids) { streaming.delete(id); streamingThoughts.delete(id) }; this.removeItemsById(threadId, event.ids) }
      else if (event.kind === "item") {
        const item = event.item
        if (item.type !== "thinking" && streamingThoughts.size) flushStreaming()
        if (item.type === "user" && !item.steered) turnId = item.id
        if (item.type === "text") { if (!item.done) { streaming.set(item.id, { text: item.text }); return this.upsertItemById(threadId, item, turnId) } streaming.delete(item.id) }
        if (item.type === "thinking") streamingThoughts.set(item.id, { text: item.text ?? "", label: item.label, dirty: false })
        this.upsertItemById(threadId, item, turnId)
      }
    }
    return {
      take: (event) => { if (!this.closed && !lost) { if (!sessionId) buffered.push(event); else applyEvent(event) } },
      bind: (id) => {
        if (this.closed) return
        lost = false; const firstBind = sessionId !== id; sessionId = id
        this.tx(() => {
          if (fixedThreadId) this.bindNativeSession(fixedThreadId, driver, id, dir)
          else this.ensureThread(driver, id, dir)
          if (buffered.length) for (const event of buffered.splice(0)) applyEvent(event)
          else if (firstBind) flushStreaming()
        })
      },
      lost: () => { lost = true; sessionId = undefined; buffered.length = 0; streaming.clear(); streamingThoughts.clear(); turnId = undefined },
      renamed: (title) => { const threadId = activeThreadId(); if (threadId) this.updateThreadById(threadId, { title }) },
      flush: () => { if (!this.closed && !lost && activeThreadId()) flushStreaming() },
    }
  }

  importLegacyAntigravityThreads(folder: string): number {
    if (this.closed) return 0
    const metaKey = `legacy_antigravity_imported:${folder}`
    if (this.q("SELECT value FROM meta WHERE key = ?").get(metaKey) || !existsSync(folder)) return 0
    let names: string[]
    try { names = readdirSync(folder).filter((n) => n.endsWith(".json")) } catch { return 0 }
    let imported = 0
    this.tx(() => {
      for (const name of names) {
        const sessionId = name.slice(0, -5)
        if (!sessionId || this.isDeleted("antigravity", sessionId) || this.hasItems("antigravity", sessionId)) continue
        const parsed = readJsonFile<{ dir?: string; title?: string; updatedAt?: number; items?: ThreadItem[] }>(join(folder, name))
        if (!parsed?.dir || !Array.isArray(parsed.items)) continue
        const updatedAt = typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now()
        this.insertImportedItemsForId(this.ensureThread("antigravity", sessionId, parsed.dir, { ...(parsed.title ? { title: parsed.title } : {}), updatedAt }), parsed.items, parsed.title, updatedAt)
        imported++
      }
      this.q("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')").run(metaKey)
    })
    return imported
  }

  /** Deletes the images nothing refers to. It reads the items a few at a time, since one read of them all holds the core up for a second or more. */
  async sweepBlobs(minAgeMs = 60 * 60_000): Promise<number> {
    if (this.closed) return 0
    const referenced = new Set<string>(), cutoff = Date.now() - minAgeMs
    const keepQueued = () => {
      for (const r of this.q<{ blobs_json: string }>("SELECT blobs_json FROM queue WHERE blobs_json != '[]'").all()) {
        for (const ref of parseJson<readonly BlobRef[]>(r.blobs_json) ?? []) referenced.add(ref.id)
      }
    }
    // `BlobStore.put` renews a file's date, so an image saved while this runs is safe. An older Comet on this database does not renew it, and can move a message from the queue to the items or back in the meantime. So the queue is read before the items and after them.
    keepQueued()
    // New rows, such as the copies a fork makes, go to the end. So this goes on until a read finds no more rows.
    for (let last = 0; ;) {
      const rows = this.q<{ rowid: number; payload_json: string | null }>("SELECT rowid, CASE WHEN payload_json LIKE '%\"blobs\"%' THEN payload_json END AS payload_json FROM items WHERE rowid > ? ORDER BY rowid LIMIT ?").all(last, SWEEP_ROWS)
      if (!rows.length) break
      last = rows.at(-1)!.rowid
      for (const r of rows) {
        const parsed = parseJson<StoredThreadItem>(r.payload_json)
        if (parsed) for (const id of this.blobs.storedItemBlobIds(parsed)) referenced.add(id)
      }
      await Bun.sleep(SWEEP_PAUSE_MS)
      // A list of references that is not complete must delete nothing.
      if (this.closed) return 0
    }
    keepQueued()
    return this.blobs.sweep(referenced, cutoff)
  }

  close() { if (!this.closed) { this.closed = true; this.db.close() } }
}
