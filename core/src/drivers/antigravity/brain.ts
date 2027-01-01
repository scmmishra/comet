import type { ContextTokenBreakdown } from "@comet/protocol"
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, type BigIntStats, type Dirent } from "node:fs"
import { lstat, readdir, readFile, realpath, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { makeTokenBreakdown, nonNegative } from "../../engine/usage"
import { parseJson, readNewJsonlLinesAsync, type JsonlCursor } from "../../platform/data-files"
import { isRecord, trimString } from "../../platform/text"
import { APP_DATA, brainFolder, geminiHome } from "./home"

const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/, HIGH = "MESSAGE_PRIORITY_HIGH"
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, LOG_SUFFIXES = [".db", ".db-wal", ".db-shm", ".db-journal", ".meta"]
const recordCache = new Map<string, { readonly stamp: string; readonly value: object | undefined }>()

export const PLANNER_RESPONSE = "PLANNER_RESPONSE"
export const READ_RECEIPTS = "read.json"
export const isSessionId = (id: string) => SESSION_ID.test(id)
export const isUuid = (id: string) => UUID.test(id)
export const recordsOf = (sessionId: string) => (SESSION_ID.test(sessionId) ? join(brainFolder(sessionId), ".system_generated") : undefined)
export const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined
export interface InboxMessage { readonly id?: unknown; readonly sender: string; readonly timestamp?: unknown; readonly priority?: unknown; readonly content?: unknown; readonly sourceMetadata?: { readonly conversationId?: unknown } | null }
export interface TranscriptUsageSnapshot { readonly model?: string; readonly last?: ContextTokenBreakdown; readonly total?: ContextTokenBreakdown }

const messageFileNames = (entries: readonly string[]) => entries.filter((name) => name.endsWith(".json") && name !== READ_RECEIPTS)
const isMissing = (error: unknown) => { const code = (error as { code?: string } | null)?.code; return code === "ENOENT" || code === "ENOTDIR" }
const lstatOrMissing = (path: string) => lstat(path).catch((error) => { if (isMissing(error)) return undefined; throw error })

export function inboxFiles(records: string): string[] | undefined {
  const dir = join(records, "messages"), stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!stat) return []
  if (!stat.isDirectory()) return undefined
  return messageFileNames(readdirSync(dir))
}
export async function inboxFilesAsync(records: string): Promise<string[] | undefined> {
  const dir = join(records, "messages"), info = await lstatOrMissing(dir).catch(() => null)
  if (info === null) return undefined
  if (!info) return []
  if (!info.isDirectory()) return undefined
  return readdir(dir).then(messageFileNames, (error) => (isMissing(error) ? [] : undefined))
}
export function inbox(records: string): InboxMessage[] | undefined {
  const names = inboxFiles(records)
  if (!names) return undefined
  const messages: InboxMessage[] = []
  for (const name of names) {
    const m = record(join(records, "messages", name)) as Partial<InboxMessage> | undefined
    if (typeof m?.sender !== "string") return undefined
    messages.push(m as InboxMessage)
  }
  return messages
}
export async function inboxAsync(records: string): Promise<InboxMessage[] | undefined> {
  const names = await inboxFilesAsync(records)
  if (!names) return undefined
  const messages: InboxMessage[] = []
  for (const name of names) {
    const m = (await recordAsync(join(records, "messages", name))) as Partial<InboxMessage> | undefined
    if (typeof m?.sender !== "string") return undefined
    messages.push(m as InboxMessage)
  }
  return messages
}
function lookupRecord(path: string, info: BigIntStats | undefined): { readonly hit: true; readonly value: object | undefined } | { readonly hit: false; readonly stamp: string } {
  if (!info?.isFile() || info.size > 1_048_576n) { recordCache.delete(path); return { hit: true, value: undefined } }
  const stamp = `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`, cached = recordCache.get(path)
  if (cached?.stamp === stamp) { recordCache.delete(path); recordCache.set(path, cached); return { hit: true, value: cached.value } }
  return { hit: false, stamp }
}
function storeRecord(path: string, stamp: string, rawText: string): object | undefined {
  const raw = parseJson(rawText), value = isRecord(raw) ? raw : undefined
  recordCache.delete(path)
  if (recordCache.size >= 4096) recordCache.delete(recordCache.keys().next().value!)
  recordCache.set(path, { stamp, value })
  return value
}
export function record(path: string): object | undefined {
  const looked = lookupRecord(path, lstatSync(path, { bigint: true, throwIfNoEntry: false }))
  return looked.hit ? looked.value : storeRecord(path, looked.stamp, readFileSync(path, "utf8"))
}
export async function recordAsync(path: string): Promise<object | undefined> {
  const info = await lstat(path, { bigint: true }).catch(() => undefined)
  const looked = lookupRecord(path, info)
  if (looked.hit) return looked.value
  const rawText = await readFile(path, "utf8").catch(() => undefined)
  return rawText === undefined ? undefined : storeRecord(path, looked.stamp, rawText)
}

export interface SwarmWorker { readonly name: string; readonly member: Readonly<Record<string, unknown>> }
/** The conversations agy started for a session, by id. No `workers` means that agy's record of its swarm is one Comet cannot read. */
interface Children { readonly subagents: readonly string[]; readonly workers: ReadonlyMap<string, SwarmWorker> | undefined }
const NO_SWARM = { members: {} }

function childrenIn(sessionId: string, files: readonly Dirent[], roster: object | undefined): Children {
  const members = (roster as { members?: unknown } | undefined)?.members
  const listed = isRecord(members) ? Object.entries(members).flatMap(([name, m]) => (isRecord(m) && typeof m.conversation_id === "string" && isSessionId(m.conversation_id) ? [{ id: m.conversation_id, name, member: m }] : [])) : undefined
  // The workers are the coordinator's. A session that only takes part in the swarm started none of them.
  const leads = listed?.some(({ id, member }) => id === sessionId && member.role === "coordinator")
  const workers = listed && new Map(leads ? listed.flatMap(({ id, ...worker }) => (worker.member.role === "coordinator" ? [] : [[id, worker] as const])) : [])
  return { subagents: files.flatMap((f) => { const id = f.name.slice(0, -5); return f.isFile() && f.name.endsWith(".json") && isSessionId(id) && !workers?.has(id) ? [id] : [] }).sort(), workers }
}
export function childrenOf(sessionId: string): Children | undefined {
  const records = recordsOf(sessionId)
  if (!records) return undefined
  const isFolder = (path: string) => !!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()
  const started = join(records, "subagents"), swarm = join(records, "swarm"), roster = join(swarm, "members.json")
  return childrenIn(sessionId, isFolder(started) ? readdirSync(started, { withFileTypes: true }) : [], isFolder(swarm) && present(roster) ? record(roster) : NO_SWARM)
}
export async function childrenOfAsync(sessionId: string): Promise<Children | undefined> {
  const records = recordsOf(sessionId)
  if (!records) return undefined
  const isFolder = async (path: string) => !!(await lstatOrMissing(path))?.isDirectory()
  const started = join(records, "subagents"), swarm = join(records, "swarm"), roster = join(swarm, "members.json")
  const files = (await isFolder(started)) ? await readdir(started, { withFileTypes: true }).catch((error) => { if (isMissing(error)) return []; throw error }) : []
  const hasRoster = (await isFolder(swarm)) && (await lstatOrMissing(roster)) !== undefined
  return childrenIn(sessionId, files, hasRoster ? await recordAsync(roster) : NO_SWARM)
}

export async function removeSessionFiles(sessionId: string) {
  if (!isUuid(sessionId)) return
  const app = await realpath(join(geminiHome(), APP_DATA)).catch(() => undefined)
  if (!app) return
  // agy keeps each subagent as a conversation of its own, and only its parent's folder names it. The loop also goes over the ones it adds.
  const ids = new Set([sessionId])
  for (const id of ids) {
    // Records behind a link are not agy's, so they name nothing to remove.
    const records = join("brain", id, ".system_generated"), own = (await realpath(join(app, records)).catch(() => undefined)) === join(app, records)
    const children = own ? await childrenOfAsync(id).catch(() => undefined) : undefined
    for (const child of [...(children?.subagents ?? []), ...(children?.workers?.keys() ?? [])]) if (isUuid(child)) ids.add(child)
  }
  const names = [...ids].flatMap((id) => [...LOG_SUFFIXES.map((s) => `conversations/${id}${s}`), `brain/${id}`, `annotations/${id}.pbtxt`])
  await Promise.all(names.map(async (name) => {
    // A folder in here may be a link to one of the user's own.
    const folder = await realpath(join(app, dirname(name))).catch(() => undefined)
    if (folder?.startsWith(`${app}/`)) await rm(join(folder, basename(name)), { recursive: true, force: true })
  }))
}

export function lastLine(path: string): string | undefined {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined
  const fd = openSync(path, "r")
  try {
    const size = fstatSync(fd).size, start = Math.max(0, size - 256 * 1024), tail = Buffer.alloc(size - start)
    const lines = tail.toString("utf8", 0, readSync(fd, tail, 0, tail.length, start)).trimEnd().split("\n")
    return lines.length > 1 || start === 0 ? lines.at(-1) : undefined
  } finally { closeSync(fd) }
}
export function pendingReply(sessionId: string): boolean {
  const records = recordsOf(sessionId)
  if (!records) return false
  try {
    const names = inboxFiles(records), receiptsPath = join(records, "messages", READ_RECEIPTS)
    const receipts = names?.length ? (present(receiptsPath) ? (record(receiptsPath) as Readonly<Record<string, unknown>> | undefined) : {}) : undefined
    const unread = !!receipts && names!.some((name) => {
      if (receipts[name.slice(0, -5)] === true) return false
      const m = record(join(records, "messages", name)) as { id?: unknown; priority?: unknown } | undefined
      return !(typeof m?.id === "string" && receipts[m.id] === true) && m?.priority === HIGH
    })
    if (unread) return true
    const step = parseJson<{ type?: unknown; content?: unknown }>(lastLine(join(records, "logs", "transcript.jsonl")))
    return step?.type === "SYSTEM_MESSAGE" && (typeof step.content !== "string" || step.content.includes(`priority=${HIGH}`) || !step.content.includes("priority=MESSAGE_PRIORITY_LOW"))
  } catch { return false }
}

export class TranscriptUsageReader {
  private readonly cursor: JsonlCursor = { offset: 0 }
  private clearGen = 0; private pending: Promise<void> = Promise.resolve()
  private model?: string; private last?: ContextTokenBreakdown; private hasTotal = false
  private total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
  constructor(private readonly transcriptPath: string) {}
  static forSession(sessionId: string) { const r = recordsOf(sessionId); return r ? new TranscriptUsageReader(join(r, "logs", "transcript.jsonl")) : undefined }
  clearLast() { this.last = undefined; this.clearGen++ }

  read(): Promise<TranscriptUsageSnapshot | undefined> {
    const startGen = this.clearGen
    const next = this.pending.then(() => this.readOnce(startGen))
    this.pending = next.then(() => undefined, () => undefined)
    return next
  }

  private async readOnce(startGen: number): Promise<TranscriptUsageSnapshot | undefined> {
    await readNewJsonlLinesAsync(this.transcriptPath, this.cursor, {
      onReset: () => {
        this.model = this.last = undefined
        this.hasTotal = false
        this.total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
      },
      onLine: (line) => {
        if (!line || !line.includes(PLANNER_RESPONSE)) return
        const e = parseJson<{ type?: unknown; model?: unknown; input_tokens?: unknown; cache_read_tokens?: unknown; output_tokens?: unknown }>(line)
        if (e?.type !== PLANNER_RESPONSE) return
        this.model = trimString(e.model) ?? this.model
        // Antigravity's `transcript.jsonl` records `input_tokens` excluding `cache_read_tokens`.
        const cached = nonNegative(e.cache_read_tokens), input = nonNegative(e.input_tokens) + cached, output = nonNegative(e.output_tokens)
        const last = makeTokenBreakdown({ inputTokens: input, cachedInputTokens: cached, outputTokens: output })
        if (!last) return
        this.last = last; this.hasTotal = true; this.total.inputTokens += input; this.total.cachedInputTokens += cached; this.total.outputTokens += output
      },
    })
    if (this.clearGen !== startGen) this.last = undefined
    const total = this.hasTotal ? makeTokenBreakdown(this.total) : undefined
    return this.model || this.last || total ? { ...(this.model ? { model: this.model } : {}), ...(this.last ? { last: this.last } : {}), ...(total ? { total } : {}) } : undefined
  }
}
