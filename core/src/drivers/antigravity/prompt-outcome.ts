import { Database } from "bun:sqlite"
import { existsSync, statSync } from "node:fs"
import { parseJson } from "../../platform/data-files"
import type { StopReason } from "./protocol"
import { sessionLog } from "./home"

export interface PromptFailure { readonly message: string; readonly repeats?: (text: string) => boolean; readonly resumeWith?: string }
export type PromptCheck = (stopReason?: StopReason) => PromptFailure | undefined
export type CompactionOutcome = { readonly compacted: true; readonly stepIndex: number } | { readonly compacted: false; readonly readable: boolean }
export type CompactionCheck = () => CompactionOutcome

export const SIGNATURE_REJECTED = "This Antigravity thread can no longer go on. The model rejects a thinking block saved in it. Start a new thread."
export const QUOTA_REACHED = "You have reached your Antigravity quota for this period."
export const VERIFY_ACCOUNT = "Google asks you to verify your Google account. Verify it, then send again."
export const STOPPED_BY_ERROR = "Antigravity stopped this turn because of an error."

const REPLY_STEP = 15, ERROR_STEP = 17, CHECKPOINT_STEP = 23, DONE_STATUS = 3
const SIGNATURE = /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/
const QUOTA = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/, RESET_TIME = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/
// Go durations use either U+00B5 (µs) or U+03BC (μs) for microseconds.
const GO_DURATION = String.raw`(?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+`
const RESET_DELAYS = [new RegExp(String.raw`\bquotaResetDelay"?\s*:\s*"?(${GO_DURATION})(?=[\s\]",}])`), new RegExp(String.raw`\bretryDelay"?\s*:\s*"?(${GO_DURATION})(?=[\s\]",}])`), new RegExp(String.raw`\bResets in (${GO_DURATION})(?!\w|\.\d)`)]
const UNIT_MS: Record<string, number> = { ns: 1e-6, us: 1e-3, µs: 1e-3, μs: 1e-3, ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }
const VERIFICATION_URL = /^https:\/\/accounts\.google\.com\/(?:v3\/)?signin\/continue\?[^\s\p{Cc}\\#]+$/u
const API_ERROR = /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s, ERROR_LINE = /\(code (\d{3})\): ([^\x00-\x1f]+)/
const turnStarts = new WeakMap<PromptCheck, { readonly sessionId: string; readonly start: number }>()

export function watchPrompt(sessionId: string, turn?: PromptCheck): PromptCheck {
  const log = watchLog(sessionId), begun = turn && turnStarts.get(turn)
  const turnStart = log && begun?.sessionId === sessionId && begun.start <= log.start ? begun.start : log?.start
  const check: PromptCheck = (stopReason) => {
    const step = log?.read((db, start) => {
      const row = db.query<{ type: number; payload: Uint8Array | null }, [number, number]>("SELECT step_type AS type, substr(step_payload, 1, ?) AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1").get(16_384, start)
      if (!row) return undefined
      const replied = db.query<unknown, [number, number]>("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1").get(turnStart ?? start, REPLY_STEP) !== null
      return { type: row.type, payload: row.payload ?? new Uint8Array(), replied }
    })
    const text = step?.type === ERROR_STEP ? new TextDecoder().decode(step.payload) : undefined
    return stopReason === "refusal" ? quotaFailure(text ?? "") : text === undefined ? undefined : failure(text, step!.replied)
  }
  if (turnStart !== undefined) turnStarts.set(check, { sessionId, start: turnStart })
  return check
}

// agy may finish its reply and never answer the prompt.
export const watchReply = (sessionId: string): (() => boolean) => {
  const log = watchLog(sessionId)
  return () => log?.read((db, start) => {
    const row = db.query<{ type: number; status: number | null }, [number]>("SELECT step_type AS type, status FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1").get(start)
    return row?.type === REPLY_STEP && row.status === DONE_STATUS
  }) ?? false
}

export function watchCompaction(sessionId: string): CompactionCheck {
  const log = watchLog(sessionId)
  if (!log) return () => ({ compacted: false, readable: false })
  return () => {
    const idx = log.read((db, start) => db.query<{ idx: number }, [number, number, number]>("SELECT idx FROM steps WHERE idx > ? AND step_type = ? AND status = ? ORDER BY idx DESC LIMIT 1").get(start, CHECKPOINT_STEP, DONE_STATUS)?.idx ?? -1)
    return idx === undefined ? { compacted: false, readable: false } : idx >= 0 ? { compacted: true, stepIndex: idx } : { compacted: false, readable: true }
  }
}

const hasSteps = (db: Database) => db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get() !== null
interface PooledLog { readonly db: Database; readonly ino?: number; dataVersion: number; steps?: boolean; maxIdx?: number }
const openLogs = new Map<string, PooledLog>()
let closingLogs = false

function scheduleLogClose() {
  if (closingLogs) return
  closingLogs = true
  queueMicrotask(() => {
    closingLogs = false
    for (const entry of openLogs.values()) { try { entry.db.close() } catch {} }
    openLogs.clear()
  })
}

const dataVersion = (db: Database) => db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version ?? -1

function pooledLog(path: string): PooledLog | undefined {
  const info = statSync(path, { throwIfNoEntry: false })
  if (!info?.isFile()) return undefined
  const cached = openLogs.get(path)
  if (cached && cached.ino === info.ino) {
    const ver = dataVersion(cached.db)
    if (ver !== cached.dataVersion) { cached.dataVersion = ver; cached.steps = undefined; cached.maxIdx = undefined }
    return cached
  }
  if (cached) { try { cached.db.close() } catch {} openLogs.delete(path) }
  const db = new Database(path, { readonly: true })
  try {
    db.exec("PRAGMA busy_timeout = 0")
    const entry: PooledLog = { db, ino: info.ino, dataVersion: dataVersion(db) }
    openLogs.set(path, entry)
    scheduleLogClose()
    return entry
  } catch (error) {
    try { db.close() } catch {}
    throw error
  }
}

const hasStepsCached = (entry: PooledLog) => (entry.steps ??= hasSteps(entry.db))

function readLog<T>(path: string, read: (entry: PooledLog) => T): T | undefined {
  try {
    const entry = pooledLog(path)
    return entry ? read(entry) : undefined
  } catch { return undefined }
}

function watchLog(sessionId: string) {
  if (!/^[\w-]+$/.test(sessionId)) return undefined
  const path = sessionLog(sessionId)
  const start = existsSync(path)
    ? readLog(path, (entry) => (hasStepsCached(entry) ? (entry.maxIdx ??= entry.db.query<{ idx: number | null }, []>("SELECT max(idx) AS idx FROM steps").get()?.idx ?? -1) : -1))
    : -1
  return start === undefined ? undefined : { start, read: <T>(read: (db: Database, start: number) => T): T | undefined => (existsSync(path) ? readLog(path, (entry) => (hasStepsCached(entry) ? read(entry.db, start) : undefined)) : undefined) }
}

function failure(text: string, replied: boolean): PromptFailure {
  const repeats = (reply: string) => { const l = reply.trim(), e = l.slice(2); return l.startsWith("⚠ ") && e.length > 0 && !e.includes("\n") && text.includes(e) }
  if (SIGNATURE.test(text)) return { message: SIGNATURE_REJECTED, repeats }
  if (QUOTA.test(text)) return { ...quotaFailure(text), repeats }
  const check = accountCheck(text)
  if (check) return { message: check.link ? `${VERIFY_ACCOUNT}\n${check.link}` : VERIFY_ACCOUNT, repeats }
  const [, code, message, status] = API_ERROR.exec(text) ?? ERROR_LINE.exec(text) ?? [], said = message?.trim()
  if (!said) return { message: STOPPED_BY_ERROR, repeats }
  const reset = (code === "429" || status === "RESOURCE_EXHAUSTED") && resetDelay(text)
  return { message: reset ? `${said}${/[.!?]$/.test(said) ? "" : "."} Try again in ${duration(reset)}.` : said, repeats, ...(code === "404" && replied ? { resumeWith: "continue" } : {}) }
}

const quotaFailure = (text: string): PromptFailure => { const reset = resetDelay(text); return { message: reset ? `${QUOTA_REACHED} It resets in ${duration(reset)}.` : QUOTA_REACHED } }

function accountCheck(text: string): { readonly link?: string } | undefined {
  for (const { index } of text.matchAll(/\{\s*"error"\s*:/g)) {
    let depth = 0, inStr = false, esc = false, raw: string | undefined
    for (let i = index; i < text.length; i++) {
      const c = text[i]
      if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false }
      else if (c === '"') inStr = true; else if (c === "{") depth++; else if (c === "}" && --depth === 0) { raw = text.slice(index, i + 1); break }
    }
    const err = parseJson<{ error?: { code?: unknown; status?: unknown; details?: unknown } }>(raw)?.error
    if (err?.code !== 403 || err.status !== "PERMISSION_DENIED" || !Array.isArray(err.details)) continue
    const info = (err.details as ({ "@type"?: unknown; domain?: unknown; reason?: unknown; metadata?: { validation_url?: unknown } | null } | null)[]).find((d) => d?.["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" && d.domain === "cloudcode-pa.googleapis.com" && d.reason === "VALIDATION_REQUIRED")
    if (!info) continue
    const link = info.metadata?.validation_url
    return typeof link === "string" && link.length <= 4096 && VERIFICATION_URL.test(link) ? { link } : {}
  }
  return undefined
}

function resetDelay(text: string): number | undefined {
  const time = Date.parse(RESET_TIME.exec(text)?.[1] ?? "")
  if (time > Date.now()) return time - Date.now()
  const delay = RESET_DELAYS.map((p) => p.exec(text)?.[1]).find((f) => f !== undefined)
  return delay === undefined ? undefined : [...delay.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g)].reduce((sum, [, n, u]) => sum + Number(n) * UNIT_MS[u!]!, 0)
}
const duration = (ms: number) => { const s = Math.ceil(ms / 1000); return [[Math.floor(s / 3600), "h"], [Math.floor((s % 3600) / 60), "m"], [s % 60, "s"]].flatMap(([n, u]) => (n ? [`${n}${u}`] : [])).join("") }
