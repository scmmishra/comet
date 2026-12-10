import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import type { StopReason } from "./protocol"
import { sessionLog } from "./home"

export interface PromptFailure {
  readonly message: string
  readonly repeats?: (text: string) => boolean
  readonly resumeWith?: string
}

export type PromptCheck = (stopReason?: StopReason) => PromptFailure | undefined

export type CompactionOutcome = { readonly compacted: true; readonly stepIndex: number } | { readonly compacted: false; readonly readable: boolean }

export type CompactionCheck = () => CompactionOutcome

export const SIGNATURE_REJECTED = "This Antigravity thread can no longer go on. The model rejects a thinking block saved in it. Start a new thread."
export const QUOTA_REACHED = "You have reached your Antigravity quota for this period."
export const VERIFY_ACCOUNT = "Google asks you to verify your Google account. Verify it, then send again."
export const STOPPED_BY_ERROR = "Antigravity stopped this turn because of an error."

const ERROR_STEP = 17
const REPLY_STEP = 15
const CHECKPOINT_STEP = 23
const DONE_STATUS = 3
const MAX_PAYLOAD_BYTES = 16_384
const SESSION_ID = /^[\w-]+$/
const SIGNATURE = /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/
const QUOTA = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/
const GO_DURATION = String.raw`(?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+`
const RESET_TIME = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/
const RESET_DELAYS = [
  new RegExp(String.raw`\bquotaResetDelay"?\s*:\s*"?(${GO_DURATION})(?=[\s\]",}])`),
  new RegExp(String.raw`\bretryDelay"?\s*:\s*"?(${GO_DURATION})(?=[\s\]",}])`),
  new RegExp(String.raw`\bResets in (${GO_DURATION})(?!\w|\.\d)`),
]
const DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g
const UNIT_MS: Record<string, number> = { ns: 1e-6, us: 1e-3, µs: 1e-3, μs: 1e-3, ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }
const ERROR_BODY = /\{\s*"error"\s*:/g
const VERIFICATION_URL = /^https:\/\/accounts\.google\.com\/(?:v3\/)?signin\/continue\?[^\s\p{Cc}\\#]+$/u
const MAX_URL = 4096
const ERROR_INFO = "type.googleapis.com/google.rpc.ErrorInfo"
const CHECK_DOMAIN = "cloudcode-pa.googleapis.com"
const CHECK_REASON = "VALIDATION_REQUIRED"
const API_ERROR = /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s
const ERROR_LINE = /\(code (\d{3})\): ([^\x00-\x1f]+)/
const NOT_FOUND = "404"
const GO_ON = "continue"
const RATE_LIMITED = "429"
const EXHAUSTED = "RESOURCE_EXHAUSTED"
const REPLY_MARK = "⚠ "

interface ErrorBody {
  readonly error?: { readonly code?: unknown; readonly status?: unknown; readonly details?: unknown }
}

interface ErrorInfo {
  readonly "@type"?: unknown
  readonly domain?: unknown
  readonly reason?: unknown
  readonly metadata?: { readonly validation_url?: unknown } | null
}

interface Step {
  readonly type: number
  readonly payload: Uint8Array
  readonly replied: boolean
}

const turnStarts = new WeakMap<PromptCheck, { readonly sessionId: string; readonly start: number }>()

export function watchPrompt(sessionId: string, turn?: PromptCheck): PromptCheck {
  const log = watchLog(sessionId)
  const begun = turn && turnStarts.get(turn)
  const turnStart = log && begun?.sessionId === sessionId && begun.start <= log.start ? begun.start : log?.start
  const check: PromptCheck = (stopReason) => {
    const step = log?.read((db, start) => stepAfter(db, start, turnStart ?? start))
    const text = step?.type === ERROR_STEP ? new TextDecoder().decode(step.payload) : undefined
    if (stopReason === "refusal") return quotaFailure(text ?? "")
    return text === undefined ? undefined : failure(text, step!.replied)
  }
  if (turnStart !== undefined) turnStarts.set(check, { sessionId, start: turnStart })
  return check
}

// agy may finish its reply and never answer the prompt.
export function watchReply(sessionId: string): () => boolean {
  const log = watchLog(sessionId)
  return () => log?.read(repliedAfter) ?? false
}

export function watchCompaction(sessionId: string): CompactionCheck {
  const log = watchLog(sessionId)
  if (!log) return () => ({ compacted: false, readable: false })
  return () => {
    const idx = log.read(checkpointAfter)
    if (idx === undefined) return { compacted: false, readable: false }
    return idx >= 0 ? { compacted: true, stepIndex: idx } : { compacted: false, readable: true }
  }
}

interface NotedLog {
  readonly start: number
  read<T>(read: (log: Database, start: number) => T): T | undefined
}

function watchLog(sessionId: string): NotedLog | undefined {
  if (!SESSION_ID.test(sessionId)) return undefined
  const path = sessionLog(sessionId)
  const start = existsSync(path) ? readLog(path, lastIndex) : -1
  if (start === undefined) return undefined
  return { start, read: (read) => (existsSync(path) ? readLog(path, (log) => read(log, start)) : undefined) }
}

function failure(text: string, replied: boolean): PromptFailure {
  const repeats = (reply: string) => {
    const line = reply.trim()
    const error = line.slice(REPLY_MARK.length)
    return line.startsWith(REPLY_MARK) && error.length > 0 && !error.includes("\n") && text.includes(error)
  }
  if (SIGNATURE.test(text)) return { message: SIGNATURE_REJECTED, repeats }
  if (QUOTA.test(text)) return { ...quotaFailure(text), repeats }
  const check = accountCheck(text)
  if (check) return { message: check.link ? `${VERIFY_ACCOUNT}\n${check.link}` : VERIFY_ACCOUNT, repeats }
  const [, code, message, status] = API_ERROR.exec(text) ?? ERROR_LINE.exec(text) ?? []
  const said = message?.trim()
  if (!said) return { message: STOPPED_BY_ERROR, repeats }
  const reset = (code === RATE_LIMITED || status === EXHAUSTED) && resetDelay(text)
  const shown = reset ? `${said}${/[.!?]$/.test(said) ? "" : "."} Try again in ${duration(reset)}.` : said
  return { message: shown, repeats, ...(code === NOT_FOUND && replied ? { resumeWith: GO_ON } : {}) }
}

function quotaFailure(text: string): PromptFailure {
  const reset = resetDelay(text)
  return { message: reset ? `${QUOTA_REACHED} It resets in ${duration(reset)}.` : QUOTA_REACHED }
}

function accountCheck(text: string): { readonly link?: string } | undefined {
  for (const start of text.matchAll(ERROR_BODY)) {
    const error = (parsed(jsonObject(text, start.index)) as ErrorBody | undefined)?.error
    if (error?.code !== 403 || error.status !== "PERMISSION_DENIED" || !Array.isArray(error.details)) continue
    const info = (error.details as (ErrorInfo | null)[]).find((detail) => detail?.["@type"] === ERROR_INFO && detail.domain === CHECK_DOMAIN && detail.reason === CHECK_REASON)
    if (!info) continue
    const link = info.metadata?.validation_url
    return typeof link === "string" && link.length <= MAX_URL && VERIFICATION_URL.test(link) ? { link } : {}
  }
  return undefined
}

function jsonObject(text: string, start: number): string | undefined {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === "{") depth++
    else if (char === "}" && --depth === 0) return text.slice(start, index + 1)
  }
  return undefined
}

function parsed(json: string | undefined): unknown {
  if (json === undefined) return undefined
  try {
    return JSON.parse(json)
  } catch {
    return undefined
  }
}

function resetDelay(text: string): number | undefined {
  const time = Date.parse(RESET_TIME.exec(text)?.[1] ?? "")
  if (time > Date.now()) return time - Date.now()
  const delay = RESET_DELAYS.map((pattern) => pattern.exec(text)?.[1]).find((found) => found !== undefined)
  if (delay === undefined) return undefined
  const ms = [...delay.matchAll(DURATION_PART)].reduce((sum, [, amount, unit]) => sum + Number(amount) * UNIT_MS[unit!]!, 0)
  return ms
}

function duration(ms: number): string {
  const seconds = Math.ceil(ms / 1000)
  const parts: [number, string][] = [
    [Math.floor(seconds / 3600), "h"],
    [Math.floor((seconds % 3600) / 60), "m"],
    [seconds % 60, "s"],
  ]
  return parts.flatMap(([amount, unit]) => (amount ? [`${amount}${unit}`] : [])).join("")
}

function readLog<T>(path: string, read: (log: Database) => T): T | undefined {
  try {
    const log = new Database(path, { readonly: true })
    try {
      log.exec("PRAGMA busy_timeout = 100")
      return read(log)
    } finally {
      log.close()
    }
  } catch {
    return undefined
  }
}

const hasSteps = (log: Database) => log.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get() !== null

function lastIndex(log: Database): number {
  if (!hasSteps(log)) return -1
  const row = log.query<{ idx: number | null }, []>("SELECT max(idx) AS idx FROM steps").get()
  return row?.idx ?? -1
}

function repliedAfter(log: Database, index: number): boolean {
  if (!hasSteps(log)) return false
  const row = log.query<{ type: number; status: number | null }, [number]>("SELECT step_type AS type, status FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1").get(index)
  return row?.type === REPLY_STEP && row.status === DONE_STATUS
}

function checkpointAfter(log: Database, index: number): number | undefined {
  if (!hasSteps(log)) return undefined
  const row = log
    .query<{ idx: number }, [number, number, number]>("SELECT idx FROM steps WHERE idx > ? AND step_type = ? AND status = ? ORDER BY idx DESC LIMIT 1")
    .get(index, CHECKPOINT_STEP, DONE_STATUS)
  return row ? row.idx : -1
}

function stepAfter(log: Database, index: number, turnIndex: number): Step | undefined {
  if (!hasSteps(log)) return undefined
  const row = log
    .query<{ type: number; payload: Uint8Array | null }, [number, number]>("SELECT step_type AS type, substr(step_payload, 1, ?) AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1")
    .get(MAX_PAYLOAD_BYTES, index)
  if (!row) return undefined
  const replied = log.query<unknown, [number, number]>("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1").get(turnIndex, REPLY_STEP) !== null
  return { type: row.type, payload: row.payload ?? new Uint8Array(), replied }
}
