/**
 * Recorded Golden Wire Replay ("VCR") harness for real Comet drivers.
 *
 * Capturing new real-world traces:
 * 1. Extract the raw sanitized JSON frames from `~/.comet` session logs or harness stdio
 *    (stripping local secrets/absolute paths, keeping cwd `/repo` and synthetic session IDs).
 * 2. Append one JSON object per line into `core/test/golden/fixtures/<driver>/<name>.jsonl`.
 * 3. Add a golden assertion in `core/test/golden/golden.test.ts` locking the canonical items and rows.
 */
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import type { CoreMessage, ThreadEvent, ThreadItem, ThreadRow } from "@comet/protocol"
import { jest } from "bun:test"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { ThreadRows, threadRows } from "../../src/desktop/thread-rows"
import type { BackgroundWork } from "../../src/drivers/antigravity/after-prompt"
import { SETTLE_MS } from "../../src/drivers/antigravity/after-prompt"
import type { SessionUpdate } from "../../src/drivers/antigravity/protocol"
import { AntigravitySession, type AntigravityHooks } from "../../src/drivers/antigravity/session"
import { FAKE_OPTIONS, fakeAcpAgent } from "../../src/drivers/antigravity/test-agent"
import { acpToolReader } from "../../src/drivers/antigravity/tools"
import { ClaudeSession } from "../../src/drivers/claude/session"
import { ModelCatalog } from "../../src/drivers/codex/models"
import { AppServer } from "../../src/drivers/codex/server"
import { CodexSession } from "../../src/drivers/codex/session"
import { fakeAppServer, MODELS } from "../../src/drivers/codex/test-app-server"
import { SessionRunner } from "../../src/engine/session"
import { LoopStore } from "../../src/engine/store"
import { until } from "../../src/test-support"
import { reduceThreadEvents } from "../contract/driver-contract"

process.env.COMET_CLAUDE ||= "/usr/bin/true"

const DIR = "/repo"
const FIXTURES = resolve(import.meta.dir, "fixtures")

export interface ReplayResult {
  readonly events: ThreadEvent[]
  readonly items: ThreadItem[]
  readonly mirroredItems: ThreadItem[]
  readonly patchedRows: ThreadRow[]
  readonly oracleRows: ThreadRow[]
  readonly busy: boolean
}

function readJsonl<T>(relPath: string): T[] {
  const raw = readFileSync(join(FIXTURES, relPath), "utf8")
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T)
}

function collectShadowRows(events: readonly ThreadEvent[]): ThreadRow[] {
  const tracker = new ThreadRows()
  let rows: ThreadRow[] = []
  const initMsg = tracker.prepare({ type: "session.history", tabId: "tab-1", items: [] })
  if (initMsg.type === "session.history" && initMsg.rows) rows = [...initMsg.rows]
  for (const event of events) {
    const update: CoreMessage | undefined = tracker.after({ type: "session.event", tabId: "tab-1", event })
    if (!update) continue
    if (update.type === "session.rows") rows = [...update.rows]
    else if (update.type === "session.rows.patch") rows = [...rows.slice(0, update.from), ...update.rows]
  }
  return rows
}

const transient = (item: ThreadItem) => item.type === "permission" || item.type === "question"

async function flushMicrotasks(rounds = 40) {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

class GoldenClaudeQuery implements AsyncIterable<SDKMessage> {
  private readonly queue: SDKMessage[] = []
  private waiting?: (res: IteratorResult<SDKMessage>) => void
  private ended = false

  constructor(readonly prompt?: AsyncIterable<SDKUserMessage>) {}

  push(msg: object) {
    const w = this.waiting
    this.waiting = undefined
    if (w) w({ value: msg as SDKMessage, done: false })
    else this.queue.push(msg as SDKMessage)
  }

  async interrupt() {}
  async setMcpServers() {
    return { added: [], removed: [], errors: {} }
  }
  async initializationResult() {
    return {}
  }
  async getContextUsage() {
    return { percentage: 8, totalTokens: 16_000, maxTokens: 200_000 }
  }
  close() {
    this.ended = true
    const w = this.waiting
    this.waiting = undefined
    w?.({ value: undefined, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: () => {
        const msg = this.queue.shift()
        if (msg) return Promise.resolve({ value: msg, done: false })
        if (this.ended) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => (this.waiting = resolve))
      },
    }
  }
}

export async function replayClaudeGolden(fixture: string): Promise<ReplayResult> {
  type Step = { readonly frame: ({ readonly action: "interrupt" } | Record<string, unknown>) }
  const steps = readJsonl<Step>(`claude/${fixture}`)
  const store = new LoopStore(":memory:")
  const events: ThreadEvent[] = []
  let activeQuery: GoldenClaudeQuery | undefined
  const readPrompts: SDKUserMessage[] = []
  let boundId: string | undefined

  const runQuery = ({ prompt }: { prompt?: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    activeQuery = new GoldenClaudeQuery(prompt)
    if (prompt) {
      void (async () => {
        for await (const msg of prompt) readPrompts.push(msg)
      })()
    }
    return activeQuery as unknown as Query
  }

  const config = {
    settings: { agent: "claude" as const, model: "default", permissionMode: "default" as const },
    onSessionId: (id: string) => (boundId = id),
  }
  const session = new SessionRunner(
    (emit, cfg) => new ClaudeSession(DIR, emit, { ...cfg, onRateLimit: () => {}, compactIdle: () => false }, runQuery as never),
    (event) => events.push(event),
    config,
    store.recorder("claude", DIR, config),
  )

  try {
    session.send("Golden prompt")
    await until(() => activeQuery !== undefined && readPrompts.length > 0)
    for (const step of steps) {
      if ("action" in step.frame && step.frame.action === "interrupt") {
        await session.interrupt()
      } else {
        activeQuery!.push(step.frame)
      }
      await flushMicrotasks(10)
    }
    await until(() => !session.busy)
    const sid = boundId ?? ""
    const reduced = reduceThreadEvents(events)
    return {
      events,
      items: reduced.items,
      mirroredItems: sid ? store.history("claude", sid) : [],
      patchedRows: collectShadowRows(events),
      oracleRows: threadRows(reduced.items, reduced.busy),
      busy: reduced.busy,
    }
  } finally {
    session.close()
    store.close()
  }
}

export async function replayCodexGolden(fixture: string): Promise<ReplayResult> {
  type Step = { readonly method: string; readonly params: Record<string, unknown> }
  const steps = readJsonl<Step>(`codex/${fixture}`)
  const store = new LoopStore(":memory:")
  const codex = fakeAppServer()
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("config/read", { config: {}, layers: null })
  codex.answer("thread/start", { thread: { id: "t1" }, model: "gpt-6.1-sol" })
  codex.answer("turn/start", { turn: { id: "turn-1", items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt: 100, completedAt: null, durationMs: null } })

  const server = new AppServer(codex.launch)
  const catalog = new ModelCatalog(server)
  const events: ThreadEvent[] = []
  let boundId: string | undefined
  const config = {
    settings: { agent: "codex" as const, model: "default", permissionMode: "default" as const },
    onSessionId: (id: string) => (boundId = id),
  }
  const session = new SessionRunner(
    (emit, cfg) => new CodexSession(DIR, emit, cfg, server, catalog),
    (event) => events.push(event),
    config,
    store.recorder("codex", DIR, config),
  )

  try {
    session.send("Golden prompt")
    await until(() => codex.sent("turn/start").length > 0)
    for (const step of steps) {
      codex.notify(step.method, step.params)
      await flushMicrotasks(10)
    }
    await until(() => !session.busy)
    const sid = boundId ?? "t1"
    const reduced = reduceThreadEvents(events)
    return {
      events,
      items: reduced.items,
      mirroredItems: store.history("codex", sid),
      patchedRows: collectShadowRows(events),
      oracleRows: threadRows(reduced.items, reduced.busy),
      busy: reduced.busy,
    }
  } finally {
    session.close()
    server.close()
    store.close()
  }
}

export async function replayAntigravityGolden(fixture: string): Promise<ReplayResult> {
  type Step =
    | { readonly background: true }
    | { readonly watchPrompt: { readonly message: string; readonly repeatsText: string } }
    | { readonly update: SessionUpdate }
    | { readonly action: "endTurn"; readonly stopReason?: string }
    | { readonly action: "settle"; readonly ms: number }

  const steps = readJsonl<Step>(`antigravity/${fixture}`)
  const hasBackground = steps.some((s) => "background" in s)
  const watchSpec = steps.find((s): s is Extract<Step, { watchPrompt: unknown }> => "watchPrompt" in s)?.watchPrompt
  const usesFakeTimers = steps.some((s) => "action" in s && s.action === "settle")

  const store = new LoopStore(":memory:")
  const agent = fakeAcpAgent()
  const events: ThreadEvent[] = []
  let boundId: string | undefined

  const background: BackgroundWork | undefined = hasBackground
    ? {
        outlivesPrompt: (call) => call.kind === "execute" && (call.rawInput as { IsDaemon?: boolean } | undefined)?.IsDaemon !== true,
        endsReply: (update) => update.sessionUpdate === "usage_update",
      }
    : undefined

  const hooks: AntigravityHooks = {
    launch: () => agent.process,
    connect: { clientInfo: { name: "golden", version: "0.0.0" } },
    modeId: () => "default",
    tools: acpToolReader,
    signedOut: () => "signed out",
    learn: () => {},
    ...(background ? { background } : {}),
    ...(watchSpec
      ? {
          watchPrompt: () => () => ({
            message: watchSpec.message,
            repeats: (text: string) => text.trim() === watchSpec.repeatsText,
          }),
        }
      : {}),
  }

  const config = {
    settings: { agent: "antigravity" as const, model: String(FAKE_OPTIONS[0]!.currentValue), permissionMode: "default" as const },
    onSessionId: (id: string) => (boundId = id),
  }
  const session = new SessionRunner(
    (emit, cfg) => new AntigravitySession(DIR, emit, cfg, hooks),
    (event) => events.push(event),
    config,
    store.recorder("antigravity", DIR, config),
  )

  try {
    session.send("Golden prompt")
    await until(() => agent.sent("session/prompt").length === 1)
    if (usesFakeTimers) jest.useFakeTimers()
    try {
      for (const step of steps) {
        if ("background" in step || "watchPrompt" in step) continue
        if ("update" in step) agent.update(step.update, "s1")
        else if (step.action === "endTurn") agent.endTurn(step.stopReason ?? "end_turn")
        else if (step.action === "settle") {
          await flushMicrotasks()
          jest.advanceTimersByTime(Math.max(step.ms, SETTLE_MS))
        }
        await flushMicrotasks()
      }
    } finally {
      if (usesFakeTimers) jest.useRealTimers()
    }
    await until(() => !session.busy)
    const sid = boundId ?? "s1"
    const reduced = reduceThreadEvents(events)
    return {
      events,
      items: reduced.items,
      mirroredItems: store.history("antigravity", sid),
      patchedRows: collectShadowRows(events),
      oracleRows: threadRows(reduced.items, reduced.busy),
      busy: reduced.busy,
    }
  } finally {
    session.close()
    store.close()
  }
}

export function nonTransientItems(items: readonly ThreadItem[]): ThreadItem[] {
  return items.filter((i) => !transient(i))
}
