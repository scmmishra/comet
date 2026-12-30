import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import * as readline from "node:readline"
import { invokeCometMcp, loadJsonState, parsePromptInput, saveJsonState, writeEditFile, type McpTarget } from "./mcp-helper"

interface FakeTurnRecord {
  id: string
  items: Record<string, unknown>[]
  itemsView: "full"
  status: "completed" | "failed" | "interrupted"
  error: { message: string; codexErrorInfo?: unknown; additionalDetails?: string | null } | null
  startedAt: number
  completedAt: number
  durationMs: number
}

interface FakeThreadRecord {
  id: string
  cwd: string
  name?: string
  preview: string
  updatedAt: number
  turns: FakeTurnRecord[]
  mcp?: McpTarget
}

interface PersistedCodexState {
  nextId: number
  threads: Record<string, FakeThreadRecord>
}

interface ActiveTurn {
  readonly threadId: string
  readonly turnId: string
  readonly items: Record<string, unknown>[]
  readonly startedAt: number
  readonly onSteer: (text: string, clientId?: string) => void
  readonly onInterrupt: () => void
}

const MODELS = [
  {
    id: "gpt-6.1-sol",
    displayName: "GPT-6.1-Sol",
    description: "GPT-6.1-Sol model",
    hidden: false,
    isDefault: true,
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
    defaultReasoningEffort: "low",
    serviceTiers: [{ id: "priority" }],
  },
  {
    id: "gpt-6-luna",
    displayName: "GPT-6-Luna",
    description: "GPT-6-Luna model",
    hidden: false,
    isDefault: false,
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
    defaultReasoningEffort: "high",
    serviceTiers: [],
  },
]

const USER_AGENT = "comet/0.167.0 (Mac OS 26.6.2; arm64) unknown (comet; 0.0.1)"
const statePath = () => join(process.env.COMET_HOME || "/tmp", "fake-codex-state.json")

let state = loadJsonState<PersistedCodexState>(statePath(), () => ({ nextId: 0, threads: {} }))
const save = () => saveJsonState(statePath(), state)
const nextId = (prefix: string) => {
  state.nextId += 1
  return `${prefix}-${state.nextId}`
}

const loadedThreads = new Set<string>()
const activeTurns = new Map<string, ActiveTurn>()
const pendingServerRequests = new Map<number | string, (msg: { result?: unknown; error?: { message: string } }) => void>()
let serverReqSeq = 1

// Stands for a trusted project's own .codex/config.toml.
function projectConfig(cwd: unknown): Record<string, unknown> {
  const file = typeof cwd === "string" ? join(cwd, ".codex", "config.json") : ""
  return file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}
}

function writeLine(msg: unknown) {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

function sendResult(id: number | string, result: unknown) {
  writeLine({ id, result })
}

function sendError(id: number | string, code: number, message: string) {
  writeLine({ id, error: { code, message } })
}

function notify(method: string, params: unknown) {
  writeLine({ method, params })
}

function askClient(method: string, params: unknown): Promise<unknown> {
  const id = `srv-${serverReqSeq++}`
  return new Promise((resolve, reject) => {
    pendingServerRequests.set(id, (msg) => {
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    })
    writeLine({ id, method, params })
  })
}

function extractPrompt(input: unknown): string {
  if (!Array.isArray(input)) return ""
  return input
    .flatMap((part) => (part && typeof part === "object" && (part as { type?: string }).type === "text" ? [String((part as { text?: string }).text ?? "")] : []))
    .join("\n")
}

function readMcpFromConfig(config: unknown): McpTarget | undefined {
  if (!config || typeof config !== "object") return undefined
  const entry = (config as Record<string, unknown>)["mcp_servers.comet"] as
    | { url?: unknown; http_headers?: { Authorization?: unknown } }
    | undefined
  if (typeof entry?.url === "string" && typeof entry.http_headers?.Authorization === "string") {
    return { url: entry.url, authorization: entry.http_headers.Authorization }
  }
  return undefined
}

function emitCompletedTurn(
  thread: FakeThreadRecord,
  turnId: string,
  items: Record<string, unknown>[],
  startedAt: number,
  status: "completed" | "failed" | "interrupted",
  error: FakeTurnRecord["error"] = null,
) {
  activeTurns.delete(thread.id)
  const completedAt = Math.floor(Date.now() / 1000)
  const record: FakeTurnRecord = {
    id: turnId,
    items,
    itemsView: "full",
    status,
    error,
    startedAt,
    completedAt,
    durationMs: 25,
  }
  thread.turns.push(record)
  thread.updatedAt = completedAt
  save()
  notify("thread/tokenUsage/updated", {
    threadId: thread.id,
    turnId,
    tokenUsage: {
      total: { totalTokens: 1000, inputTokens: 600, cachedInputTokens: 0, outputTokens: 400, reasoningOutputTokens: 0 },
      last: { totalTokens: 1000, inputTokens: 600, cachedInputTokens: 0, outputTokens: 400, reasoningOutputTokens: 0 },
      modelContextWindow: 200_000,
    },
  })
  notify("turn/completed", { threadId: thread.id, turn: record })
}

async function runTurn(thread: FakeThreadRecord, params: Record<string, unknown>) {
  const turnId = nextId("turn")
  const startedAt = Math.floor(Date.now() / 1000)
  const input = params.input
  const rawText = extractPrompt(input)
  const clientId = typeof params.clientUserMessageId === "string" ? params.clientUserMessageId : undefined
  const parsed = parsePromptInput(rawText)

  if (!thread.preview) thread.preview = parsed.userText || "Conversation"
  const userItem: Record<string, unknown> = {
    type: "userMessage",
    id: nextId("u"),
    ...(clientId ? { clientId } : {}),
    content: Array.isArray(input) ? input : [{ type: "text", text: rawText, text_elements: [] }],
  }
  const items: Record<string, unknown>[] = [userItem]

  const inProgress = {
    id: turnId,
    items: [],
    itemsView: "notLoaded",
    status: "inProgress",
    error: null,
    startedAt,
    completedAt: null,
    durationMs: null,
  }
  const replyPromise = Promise.withResolvers<"steered" | "interrupted">()
  let steeredText: string | undefined

  activeTurns.set(thread.id, {
    threadId: thread.id,
    turnId,
    items,
    startedAt,
    onSteer(steerRaw, steerClientId) {
      if (parsed.directive.kind === "hold-steer") return
      const steerMsg: Record<string, unknown> = {
        type: "userMessage",
        id: nextId("u"),
        ...(steerClientId ? { clientId: steerClientId } : {}),
        content: [{ type: "text", text: steerRaw, text_elements: [] }],
      }
      items.push(steerMsg)
      notify("item/started", { threadId: thread.id, turnId, item: steerMsg })
      notify("item/completed", { threadId: thread.id, turnId, item: steerMsg })
      steeredText = steerRaw
      replyPromise.resolve("steered")
    },
    onInterrupt() {
      replyPromise.resolve("interrupted")
    },
  })

  notify("turn/started", { threadId: thread.id, turn: inProgress })
  notify("item/started", { threadId: thread.id, turnId, item: userItem })
  notify("item/completed", { threadId: thread.id, turnId, item: userItem })

  const emitReply = (fullText: string, midChunk?: string) => {
    const msgId = nextId("msg")
    const openMsg = { type: "agentMessage", id: msgId, text: "", phase: null }
    notify("item/started", { threadId: thread.id, turnId, item: openMsg })
    if (midChunk !== undefined) {
      const rest = fullText.slice(midChunk.length)
      notify("item/agentMessage/delta", { threadId: thread.id, turnId, itemId: msgId, delta: midChunk })
      if (rest) notify("item/agentMessage/delta", { threadId: thread.id, turnId, itemId: msgId, delta: rest })
    } else {
      const half = Math.max(1, Math.floor(fullText.length / 2))
      notify("item/agentMessage/delta", { threadId: thread.id, turnId, itemId: msgId, delta: fullText.slice(0, half) })
      if (fullText.length > half) notify("item/agentMessage/delta", { threadId: thread.id, turnId, itemId: msgId, delta: fullText.slice(half) })
    }
    const doneMsg = { type: "agentMessage", id: msgId, text: fullText, phase: null, completedAtMs: Date.now() }
    items.push(doneMsg)
    notify("item/completed", { threadId: thread.id, turnId, item: doneMsg })
  }

  try {
    const directive = parsed.directive
    if (directive.kind === "fail") {
      emitCompletedTurn(thread, turnId, items, startedAt, "failed", { message: "Simulated failure" })
      return
    }
    if (directive.kind === "edit") {
      const fullPath = writeEditFile(thread.cwd, directive.relPath, directive.content)
      const fcId = nextId("fc")
      const openFc = { type: "fileChange", id: fcId, changes: [{ path: fullPath, kind: { type: "update" }, diff: "" }], status: "inProgress" }
      const doneFc = { type: "fileChange", id: fcId, changes: [{ path: fullPath, kind: { type: "update" }, diff: "" }], status: "completed", completedAtMs: Date.now() }
      notify("item/started", { threadId: thread.id, turnId, item: openFc })
      items.push(doneFc)
      notify("item/completed", { threadId: thread.id, turnId, item: doneFc })
      emitReply(`Edited ${directive.relPath}`)
      emitCompletedTurn(thread, turnId, items, startedAt, "completed")
      return
    }
    if (directive.kind === "ask-permission") {
      const cmdId = nextId("cmd")
      const openCmd = {
        type: "commandExecution",
        id: cmdId,
        command: "echo approved",
        cwd: thread.cwd,
        processId: null,
        status: "inProgress",
        aggregatedOutput: null,
        exitCode: null,
      }
      notify("item/started", { threadId: thread.id, turnId, item: openCmd })
      const reply = (await askClient("item/commandExecution/requestApproval", {
        threadId: thread.id,
        turnId,
        itemId: cmdId,
        approvalId: "apr-1",
        command: "echo approved",
        cwd: thread.cwd,
        reason: "Needs approval",
      })) as { decision?: string } | undefined
      const decision = String(reply?.decision ?? "decline")
      const accepted = decision === "accept" || decision === "acceptForSession"
      const doneCmd = {
        ...openCmd,
        status: accepted ? "completed" : "declined",
        aggregatedOutput: accepted ? "approved\n" : "",
        exitCode: accepted ? 0 : 1,
        completedAtMs: Date.now(),
      }
      items.push(doneCmd)
      notify("item/completed", { threadId: thread.id, turnId, item: doneCmd })
      emitReply(`Decision: ${decision}`)
      emitCompletedTurn(thread, turnId, items, startedAt, "completed")
      return
    }
    if (directive.kind === "slow") {
      const msgId = nextId("msg")
      notify("item/started", { threadId: thread.id, turnId, item: { type: "agentMessage", id: msgId, text: "", phase: null } })
      notify("item/agentMessage/delta", { threadId: thread.id, turnId, itemId: msgId, delta: "Working..." })
      const outcome = await replyPromise.promise
      if (outcome === "interrupted") {
        emitCompletedTurn(thread, turnId, items, startedAt, "interrupted")
        return
      }
      const suffix = ` + steered: ${steeredText ?? ""}`
      notify("item/agentMessage/delta", { threadId: thread.id, turnId, itemId: msgId, delta: suffix })
      const doneMsg = { type: "agentMessage", id: msgId, text: `Working...${suffix}`, phase: null, completedAtMs: Date.now() }
      items.push(doneMsg)
      notify("item/completed", { threadId: thread.id, turnId, item: doneMsg })
      emitCompletedTurn(thread, turnId, items, startedAt, "completed")
      return
    }
    if (directive.kind === "stream") {
      const msgId = nextId("msg")
      notify("item/started", { threadId: thread.id, turnId, item: { type: "agentMessage", id: msgId, text: "", phase: null } })
      let text = ""
      for (let word = 0; word < 100; word++) {
        const delta = `w${word} `
        text += delta
        notify("item/agentMessage/delta", { threadId: thread.id, turnId, itemId: msgId, delta })
        await Bun.sleep(5)
      }
      const doneMsg = { type: "agentMessage", id: msgId, text, phase: null, completedAtMs: Date.now() }
      items.push(doneMsg)
      notify("item/completed", { threadId: thread.id, turnId, item: doneMsg })
      emitCompletedTurn(thread, turnId, items, startedAt, "completed")
      return
    }
    if (directive.kind === "hold-steer") {
      const msgId = nextId("msg")
      notify("item/started", { threadId: thread.id, turnId, item: { type: "agentMessage", id: msgId, text: "", phase: null } })
      notify("item/agentMessage/delta", { threadId: thread.id, turnId, itemId: msgId, delta: "Working..." })
      await replyPromise.promise
      const doneMsg = { type: "agentMessage", id: msgId, text: "Working...", phase: null, completedAtMs: Date.now() }
      items.push(doneMsg)
      notify("item/completed", { threadId: thread.id, turnId, item: doneMsg })
      emitCompletedTurn(thread, turnId, items, startedAt, "interrupted")
      return
    }
    if (directive.kind === "elicit-comet") {
      const reply = await askClient("mcpServer/elicitation/request", {
        threadId: thread.id,
        turnId,
        serverName: "comet",
        mode: "form",
        _meta: directive.tool ? { tool_name: directive.tool, persist: "session" } : { persist: "session" },
        message: directive.tool ? `Allow comet to run ${directive.tool}?` : "Unparseable comet request?",
        requestedSchema: { type: "object", properties: { approve: { type: "boolean" } } },
      })
      emitReply(`Elicitation:${JSON.stringify(reply)}`)
      emitCompletedTurn(thread, turnId, items, startedAt, "completed")
      return
    }
    if (directive.kind === "call-mcp") {
      const callId = nextId("mcp")
      const openMcp = {
        type: "mcpToolCall",
        id: callId,
        server: "comet",
        tool: directive.tool,
        arguments: directive.args,
        status: "inProgress",
        result: null,
        error: null,
      }
      notify("item/started", { threadId: thread.id, turnId, item: openMcp })
      const res = await invokeCometMcp(thread.mcp, directive.tool, directive.args, directive.abortMs)
      const doneMcp = {
        ...openMcp,
        status: res.isError ? "failed" : "completed",
        result: res.isError ? null : { content: [{ type: "text", text: res.text }] },
        error: res.isError ? { message: res.text } : null,
        completedAtMs: Date.now(),
      }
      items.push(doneMcp)
      notify("item/completed", { threadId: thread.id, turnId, item: doneMcp })
      const prefix = parsed.hasHandoff ? "HANDOFF:" : parsed.hasContext ? "CONTEXT:" : ""
      emitReply(`${prefix}MCP:${directive.tool}:${res.text}`)
      emitCompletedTurn(thread, turnId, items, startedAt, "completed")
      return
    }

    if (directive.kind === "read-prompt") {
      emitReply(rawText)
      emitCompletedTurn(thread, turnId, items, startedAt, "completed")
      return
    }

    if (directive.kind === "speed") {
      emitReply(`Speed: ${params.serviceTier ?? "standard"}`)
      emitCompletedTurn(thread, turnId, items, startedAt, "completed")
      return
    }

    if (directive.kind === "reroute") {
      const tokenUsage = { last: { totalTokens: 20_000 }, modelContextWindow: 200_000 }
      notify("thread/tokenUsage/updated", { threadId: thread.id, turnId, tokenUsage })
      notify("model/rerouted", { threadId: thread.id, turnId, fromModel: "gpt-6.1-sol", toModel: "gpt-6-luna", reason: "highRiskCyberActivity" })
      notify("thread/tokenUsage/updated", { threadId: thread.id, turnId, tokenUsage })
      emitReply("Rerouted")
      emitCompletedTurn(thread, turnId, items, startedAt, "completed")
      return
    }

    if (directive.kind === "delay") {
      await Bun.sleep(directive.ms)
      emitReply(`Reply: ${directive.text}`)
      emitCompletedTurn(thread, turnId, items, startedAt, "completed")
      return
    }

    const reasonItem = { type: "reasoning", id: nextId("rsn"), summary: ["Thinking about the request"], content: [] }
    notify("item/started", { threadId: thread.id, turnId, item: reasonItem })
    items.push({ ...reasonItem, completedAtMs: Date.now() })
    notify("item/completed", { threadId: thread.id, turnId, item: reasonItem })
    const prefix = parsed.hasHandoff ? "Handoff " : parsed.hasContext ? "Context " : ""
    emitReply(`${prefix}Reply: ${parsed.userText}`, `${prefix}Reply: `)
    emitCompletedTurn(thread, turnId, items, startedAt, "completed")
  } catch (error) {
    emitCompletedTurn(thread, turnId, items, startedAt, "failed", { message: error instanceof Error ? error.message : String(error) })
  }

  return inProgress
}

async function handleRequest(id: number | string, method: string, params: Record<string, unknown> = {}) {
  switch (method) {
    case "initialize":
      return sendResult(id, { userAgent: USER_AGENT })
    case "account/read":
      return sendResult(id, {
        account: { type: "chatgpt", email: "test@example.com", planType: "plus" },
        requiresOpenaiAuth: true,
      })
    case "account/rateLimits/read":
      return sendResult(id, { rateLimits: { limitId: "codex", limitName: null, primary: null, secondary: null } })
    case "config/read":
      return sendResult(id, { config: { ...JSON.parse(process.env.FAKE_CODEX_CONFIG ?? "{}"), ...projectConfig(params?.cwd) }, layers: null })
    case "model/list":
      return sendResult(id, { data: MODELS, nextCursor: null })
    case "thread/loaded/list":
      return sendResult(id, { data: [...loadedThreads] })
    case "thread/start": {
      const threadId = nextId("codex-thread")
      const now = Math.floor(Date.now() / 1000)
      const thread: FakeThreadRecord = {
        id: threadId,
        cwd: String(params.cwd ?? process.cwd()),
        preview: "",
        updatedAt: now,
        turns: [],
        mcp: readMcpFromConfig(params.config),
      }
      state.threads[threadId] = thread
      loadedThreads.add(threadId)
      save()
      return sendResult(id, { thread: { id: threadId }, model: String(params.model ?? "gpt-6.1-sol") })
    }
    case "thread/resume": {
      const threadId = String(params.threadId)
      const thread = state.threads[threadId]
      if (!thread) return sendError(id, -32600, `no rollout found for thread id ${threadId}`)
      if (typeof params.cwd === "string") thread.cwd = params.cwd
      const mcp = readMcpFromConfig(params.config)
      if (mcp) thread.mcp = mcp
      loadedThreads.add(threadId)
      save()
      return sendResult(id, { thread: { id: threadId }, model: String(params.model ?? "gpt-6.1-sol") })
    }
    case "thread/unsubscribe": {
      const threadId = String(params.threadId)
      loadedThreads.delete(threadId)
      notify("thread/closed", { threadId })
      return sendResult(id, { status: "unsubscribed" })
    }
    case "thread/list": {
      const folders = params.cwd === undefined ? undefined : [params.cwd].flat()
      const data = Object.values(state.threads)
        .filter((t) => !folders || folders.includes(t.cwd))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((t) => ({ id: t.id, preview: t.preview, ...(t.name ? { name: t.name } : {}), updatedAt: t.updatedAt, cwd: t.cwd, turns: [] }))
      return sendResult(id, { data, nextCursor: null })
    }
    case "thread/read": {
      // The user's own `codex` may have written to the thread since.
      if (!activeTurns.size) state = loadJsonState<PersistedCodexState>(statePath(), () => state)
      const threadId = String(params.threadId)
      const thread = state.threads[threadId]
      if (!thread) return sendError(id, -32600, `no rollout found for thread id ${threadId}`)
      return sendResult(id, {
        thread: {
          id: thread.id,
          preview: thread.preview,
          ...(thread.name ? { name: thread.name } : {}),
          updatedAt: thread.updatedAt,
          status: { type: activeTurns.has(thread.id) ? "active" : "idle" },
          turns: params.includeTurns === false ? [] : thread.turns,
        },
      })
    }
    case "thread/turns/list": {
      const threadId = String(params.threadId)
      const thread = state.threads[threadId]
      if (!thread) return sendError(id, -32600, `no rollout found for thread id ${threadId}`)
      const data = params.sortDirection === "desc" ? [...thread.turns].reverse() : [...thread.turns]
      return sendResult(id, { data, nextCursor: null })
    }
    case "thread/revert": {
      const thread = state.threads[String(params.threadId)]
      if (!thread) return sendError(id, -32600, `no rollout found for thread id ${String(params.threadId)}`)
      const before = String(params.beforeTurnId)
      const idx = thread.turns.findIndex((t) => t.id === before)
      if (idx >= 0) thread.turns = thread.turns.slice(0, idx)
      thread.updatedAt = Math.floor(Date.now() / 1000)
      save()
      return sendResult(id, {})
    }
    case "thread/fork": {
      const src = state.threads[String(params.threadId)]
      if (!src) return sendError(id, -32600, `no rollout found for thread id ${String(params.threadId)}`)
      const newId = nextId("codex-thread")
      const lastTurnId = typeof params.lastTurnId === "string" ? params.lastTurnId : undefined
      const cut = lastTurnId ? src.turns.findIndex((t) => t.id === lastTurnId) : src.turns.length - 1
      const turns = cut >= 0 ? structuredClone(src.turns.slice(0, cut + 1)) : []
      state.threads[newId] = {
        id: newId,
        cwd: src.cwd,
        preview: src.preview,
        updatedAt: Math.floor(Date.now() / 1000),
        turns,
        mcp: src.mcp,
      }
      loadedThreads.add(newId)
      save()
      return sendResult(id, { thread: { id: newId } })
    }
    case "thread/name/set": {
      const thread = state.threads[String(params.threadId)]
      if (!thread) return sendError(id, -32600, `no rollout found for thread id ${String(params.threadId)}`)
      thread.name = String(params.name ?? "")
      save()
      return sendResult(id, {})
    }
    case "thread/delete": {
      const threadId = String(params.threadId)
      delete state.threads[threadId]
      loadedThreads.delete(threadId)
      save()
      return sendResult(id, {})
    }
    case "turn/start": {
      const threadId = String(params.threadId)
      const thread = state.threads[threadId]
      if (!thread) return sendError(id, -32600, `no rollout found for thread id ${threadId}`)
      const turnId = `turn-${state.nextId + 1}`
      const startedAt = Math.floor(Date.now() / 1000)
      sendResult(id, {
        turn: {
          id: turnId,
          items: [],
          itemsView: "notLoaded",
          status: "inProgress",
          error: null,
          startedAt,
          completedAt: null,
          durationMs: null,
        },
      })
      void runTurn(thread, params)
      return
    }
    case "thread/compact/start": {
      const thread = state.threads[String(params.threadId)]
      if (!thread) return sendError(id, -32600, `no rollout found for thread id ${String(params.threadId)}`)
      const turnId = nextId("turn"), startedAt = Math.floor(Date.now() / 1000), item = { type: "contextCompaction", id: nextId("c") }
      sendResult(id, {})
      notify("turn/started", { threadId: thread.id, turn: { id: turnId, items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt, completedAt: null, durationMs: null } })
      notify("item/started", { threadId: thread.id, turnId, item })
      notify("item/completed", { threadId: thread.id, turnId, item })
      emitCompletedTurn(thread, turnId, [item], startedAt, "completed")
      return
    }
    case "turn/steer": {
      const threadId = String(params.threadId)
      const active = activeTurns.get(threadId)
      if (!active) return sendError(id, -32600, "No running turn")
      const clientId = typeof params.clientUserMessageId === "string" ? params.clientUserMessageId : undefined
      sendResult(id, { turnId: active.turnId })
      active.onSteer(extractPrompt(params.input), clientId)
      return
    }
    case "turn/interrupt": {
      const threadId = String(params.threadId)
      const active = activeTurns.get(threadId)
      sendResult(id, {})
      active?.onInterrupt()
      return
    }
    default:
      return sendError(id, -32601, `Unknown method ${method}`)
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on("line", (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line) as {
    id?: number | string
    method?: string
    params?: Record<string, unknown>
    result?: unknown
    error?: { message: string }
  }
  if (msg.method && msg.id !== undefined) {
    void handleRequest(msg.id, msg.method, msg.params)
  } else if (!msg.method && msg.id !== undefined) {
    const resolver = pendingServerRequests.get(msg.id)
    if (resolver) {
      pendingServerRequests.delete(msg.id)
      resolver(msg)
    }
  }
})
rl.on("close", () => process.exit(0))
