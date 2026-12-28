import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import type { QueuedMessage, RunSettings, ThreadEvent } from "@comet/protocol"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Driver, DriverHost, DriverReading, DriverSessionConfig } from "../../src/engine/driver"
import { SessionRunner } from "../../src/engine/session"
import { LoopStore } from "../../src/engine/store"
import { tempFolder, until, useTempHome } from "../../src/test-support"
import { antigravityAgent } from "../../src/drivers/antigravity"
import { AntigravitySession, type AntigravityHooks } from "../../src/drivers/antigravity/session"
import { acpToolReader } from "../../src/drivers/antigravity/tools"
import { FAKE_OPTIONS, fakeAcpAgent } from "../../src/drivers/antigravity/test-agent"
import { claudeAgent } from "../../src/drivers/claude"
import { ClaudeSession } from "../../src/drivers/claude/session"
import { codexAgent } from "../../src/drivers/codex"
import { ModelCatalog } from "../../src/drivers/codex/models"
import { AppServer } from "../../src/drivers/codex/server"
import { CodexSession } from "../../src/drivers/codex/session"
import { fakeAppServer, MODELS } from "../../src/drivers/codex/test-app-server"
import { defineDriverContract, reduceThreadEvents, type DriverContractHarness, type DriverProbe } from "./driver-contract"

process.env.COMET_CLAUDE ||= "/usr/bin/true"
useTempHome()

const DIR = "/work/contract"

class ContractFakeQuery implements AsyncIterable<SDKMessage> {
  closed = false
  interrupts = 0
  private readonly messages: SDKMessage[] = []
  private waiting?: { resolve: (res: IteratorResult<SDKMessage>) => void; reject: (err: Error) => void }
  private ended = false

  constructor(
    readonly options: Options,
    readonly prompt?: AsyncIterable<SDKUserMessage>,
  ) {}

  push(message: object) {
    const waiting = this.waiting
    this.waiting = undefined
    if (waiting) waiting.resolve({ value: message as SDKMessage, done: false })
    else this.messages.push(message as SDKMessage)
  }

  end() {
    this.ended = true
    const waiting = this.waiting
    this.waiting = undefined
    waiting?.resolve({ value: undefined, done: true })
  }

  async interrupt() {
    this.interrupts++
  }

  async setMcpServers() {
    return { added: [], removed: [], errors: {} }
  }

  async initializationResult() {
    return {}
  }

  async getContextUsage() {
    return { percentage: 5, totalTokens: 1000, maxTokens: 200_000, model: "claude-opus-5-5" }
  }

  async backgroundTasks() {
    return true
  }

  close() {
    this.closed = true
    this.end()
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: () => {
        const msg = this.messages.shift()
        if (msg) return Promise.resolve({ value: msg, done: false })
        if (this.ended) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve, reject) => (this.waiting = { resolve, reject }))
      },
    }
  }
}

function makeClaudeHarness(opts?: { readonly resume?: string; readonly permissionMode?: "default" | "bypassPermissions" }): DriverContractHarness {
  const store = new LoopStore(":memory:")
  const events: ThreadEvent[] = []
  const sessionIds: string[] = []
  const unsent: QueuedMessage[][] = []
  let lost = 0
  const queries: ContractFakeQuery[] = []
  const inboxRead: SDKUserMessage[] = []

  const sid = opts?.resume === "missing-session-id" ? "missing-session-id" : "claude-contract-s1"
  let sentInit = false
  const runQuery = ({ prompt, options }: { prompt?: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    const q = new ContractFakeQuery(options ?? {}, prompt)
    queries.push(q)
    if (opts?.resume !== "missing-session-id" && !sentInit) {
      sentInit = true
      q.push({ type: "system", subtype: "init", uuid: "init-1", session_id: sid, model: "claude-opus-5-5", permissionMode: settings.permissionMode })
    }
    if (prompt) {
      void (async () => {
        for await (const msg of prompt) inboxRead.push(msg)
      })()
    }
    return q as unknown as Query
  }

  const settings: RunSettings = { agent: "claude", model: "default", permissionMode: opts?.permissionMode ?? "default" }
  const sessionConfig: DriverSessionConfig = {
    settings,
    ...(opts?.resume ? { resume: opts.resume } : {}),
    onSessionId: (id) => sessionIds.push(id),
    onSessionLost: () => lost++,
    onUnsent: (msgs) => unsent.push([...msgs]),
    compactIdle: () => false,
  } as DriverSessionConfig

  const session = new SessionRunner(
    (emit, cfg) =>
      new ClaudeSession(
        DIR,
        emit,
        { ...cfg, onRateLimit: () => {}, compactIdle: () => false },
        runQuery as never,
      ),
    (event) => events.push(event),
    sessionConfig,
    store.recorder("claude", DIR, sessionConfig),
  )

  const ensureInit = async () => {
    await until(() => queries.length > 0 && inboxRead.length > 0)
    if (opts?.resume !== "missing-session-id") await until(() => sessionIds.length > 0)
    return queries.at(-1)!
  }

  let seq = 1
  if (opts?.resume === "missing-session-id") {
    void until(() => queries.length > 0 && inboxRead.length > 0).then(() => {
      const q = queries.at(-1)!
      q.push({
        type: "result",
        subtype: "error_during_execution",
        uuid: `res-lost-${seq++}`,
        session_id: "missing-session-id",
        duration_ms: 1,
        is_error: true,
        errors: ["No conversation found with session ID: missing-session-id"],
      })
    })
  }

  return {
    session,
    events,
    store,
    sessionIds,
    unsent,
    reducedItems: () => reduceThreadEvents(events).items,
    sessionLostCount: () => lost,
    async completeTurnWithTextAndThought(thoughtText, chunks) {
      const q = await ensureInit()
      const assistantUuid = `asst-${seq++}`
      q.push({ type: "stream_event", uuid: `se-${seq++}`, session_id: sid, parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } })
      q.push({ type: "stream_event", uuid: `se-${seq++}`, session_id: sid, parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: thoughtText } } })
      q.push({ type: "stream_event", uuid: `se-${seq++}`, session_id: sid, parent_tool_use_id: null, event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } })
      for (const chunk of chunks) {
        q.push({ type: "stream_event", uuid: `se-${seq++}`, session_id: sid, parent_tool_use_id: null, event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: chunk } } })
      }
      q.push({
        type: "assistant",
        uuid: assistantUuid,
        session_id: sid,
        parent_tool_use_id: null,
        message: { role: "assistant", content: [{ type: "thinking", thinking: thoughtText }, { type: "text", text: chunks.join("") }] },
      })
      q.push({ type: "result", subtype: "success", uuid: `res-${seq++}`, session_id: sid, duration_ms: 5, is_error: false })
    },
    async emitLoneSurrogateDelta(rawChunk) {
      const q = await ensureInit()
      q.push({ type: "stream_event", uuid: `se-${seq++}`, session_id: sid, parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } })
      q.push({ type: "stream_event", uuid: `se-${seq++}`, session_id: sid, parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: rawChunk } } })
      q.push({ type: "assistant", uuid: `asst-${seq++}`, session_id: sid, parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: rawChunk }] } })
      q.push({ type: "result", subtype: "success", uuid: `res-${seq++}`, session_id: sid, duration_ms: 5, is_error: false })
    },
    async emitToolStartAndComplete(command, output) {
      const q = await ensureInit()
      const callId = `tu-${seq++}`
      q.push({ type: "assistant", uuid: `asst-${seq++}`, session_id: sid, parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "tool_use", id: callId, name: "Bash", input: { command } }] } })
      await until(() => reduceThreadEvents(events).items.some((i) => i.type === "tool" && i.id === callId))
      q.push({ type: "user", uuid: `usr-${seq++}`, session_id: sid, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: output, is_error: false }] } })
    },
    async emitPermissionRequest() {
      const q = await ensureInit()
      const toolUseID = `perm-${seq++}`
      const ac = new AbortController()
      const settled = q.options.canUseTool!("Bash", { command: "ls" }, { signal: ac.signal, toolUseID, requestId: toolUseID, suggestions: [] })
      return { requestId: toolUseID, settled }
    },
    async emitQuestionRequest() {
      const q = await ensureInit()
      const toolUseID = `ask-${seq++}`
      const ac = new AbortController()
      const settled = q.options.canUseTool!(
        "AskUserQuestion",
        { questions: [{ header: "H", question: "Pick?", options: [{ label: "A" }], multiSelect: false }] },
        { signal: ac.signal, toolUseID, requestId: toolUseID, suggestions: [] },
      )
      return { requestId: toolUseID, settled }
    },
    async finishRunningTurn(stopped = false) {
      const q = await ensureInit()
      q.push({
        type: "result",
        subtype: stopped ? "error_during_execution" : "success",
        uuid: `res-${seq++}`,
        session_id: sid,
        duration_ms: 5,
        is_error: false,
        errors: [],
      })
    },
    async acknowledgeInterrupt() {
      const q = await ensureInit()
      await until(() => q.interrupts > 0)
      q.push({ type: "result", subtype: "success", uuid: `res-${seq++}`, session_id: sid, duration_ms: 5, is_error: false })
    },
    async acceptOrDropSteer(mode, steerText) {
      const q = await ensureInit()
      await until(() => inboxRead.some((m) => (typeof m.message.content === "string" ? m.message.content : "") === steerText))
      const steerMsg = inboxRead.find((m) => m.message.content === steerText)!
      if (mode === "take") {
        q.push({ type: "result", subtype: "success", uuid: `cut-${seq++}`, session_id: sid, duration_ms: 1, is_error: false, terminal_reason: "aborted_streaming" } as never)
        q.push({ type: "assistant", uuid: `asst-${seq++}`, session_id: sid, parent_tool_use_id: null, user_message_uuid: steerMsg.uuid, message: { role: "assistant", content: [{ type: "text", text: "Steered ok" }] } } as never)
        q.push({ type: "result", subtype: "success", uuid: `res-${seq++}`, session_id: sid, duration_ms: 5, is_error: false, user_message_uuids: [steerMsg.uuid] } as never)
      }
    },
    async simulateCrash() {
      const q = await ensureInit()
      q.end()
    },
    emitLateNoiseAfterClose() {
      queries.at(-1)?.push({ type: "assistant", uuid: `late-${seq++}`, session_id: sid, parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "Late noise" }] } })
    },
    cleanup() {
      session.close()
      store.close()
    },
  }
}

function makeCodexHarness(opts?: { readonly resume?: string; readonly permissionMode?: "default" | "bypassPermissions" }): DriverContractHarness {
  const store = new LoopStore(":memory:")
  const codex = fakeAppServer()
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("config/read", { config: {}, layers: null })
  const threadId = opts?.resume ?? "codex-contract-t1"
  const turnId = "codex-turn-1"
  if (opts?.resume === "missing-session-id") {
    codex.answer("thread/resume", () => {
      throw Object.assign(new Error("no rollout"), { code: -32600, reason: "no rollout found for thread id missing-session-id" })
    })
  } else {
    codex.answer("thread/start", { thread: { id: threadId }, model: "gpt-6.1-sol" })
    codex.answer("thread/resume", { thread: { id: threadId }, model: "gpt-6.1-sol" })
  }
  codex.answer("turn/start", { turn: { id: turnId, items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt: 100, completedAt: null, durationMs: null } })
  codex.answer("turn/steer", { turnId })
  codex.answer("turn/interrupt", {})
  codex.answer("thread/unsubscribe", { status: "unsubscribed" })

  const server = new AppServer(codex.launch)
  const catalog = new ModelCatalog(server)
  const events: ThreadEvent[] = []
  const sessionIds: string[] = []
  const unsent: QueuedMessage[][] = []
  let lost = 0
  const sessionConfig: DriverSessionConfig = {
    settings: { agent: "codex", model: "default", permissionMode: opts?.permissionMode ?? "default" },
    ...(opts?.resume ? { resume: opts.resume } : {}),
    onSessionId: (id) => sessionIds.push(id),
    onSessionLost: () => lost++,
    onUnsent: (msgs) => unsent.push([...msgs]),
  }
  const session = new SessionRunner(
    (emit, cfg) => new CodexSession(DIR, emit, cfg, server, catalog),
    (event) => events.push(event),
    sessionConfig,
    store.recorder("codex", DIR, sessionConfig),
  )

  const ensureStarted = async () => {
    await until(() => codex.sent("turn/start").length > 0)
    if (!sessionIds.length && opts?.resume !== "missing-session-id") await until(() => sessionIds.length > 0)
    codex.notify("turn/started", { threadId, turn: { id: turnId, items: [], itemsView: "full", status: "inProgress", error: null, startedAt: 100, completedAt: null, durationMs: null } })
    const startParams = codex.sent("turn/start").at(-1) as { clientUserMessageId?: string } | undefined
    if (startParams?.clientUserMessageId) {
      const um = { type: "userMessage", id: "um-1", clientId: startParams.clientUserMessageId, content: [{ type: "text", text: "msg" }] }
      codex.notify("item/started", { threadId, turnId, item: um })
      codex.notify("item/completed", { threadId, turnId, item: um })
    }
  }

  let seq = 1
  return {
    session,
    events,
    store,
    sessionIds,
    unsent,
    reducedItems: () => reduceThreadEvents(events).items,
    sessionLostCount: () => lost,
    async completeTurnWithTextAndThought(thoughtText, chunks) {
      await ensureStarted()
      const rsn = { type: "reasoning", id: `rsn-${seq++}`, summary: [thoughtText], content: [] }
      codex.notify("item/started", { threadId, turnId, item: rsn })
      codex.notify("item/completed", { threadId, turnId, item: rsn })
      const msgId = `msg-${seq++}`
      codex.notify("item/started", { threadId, turnId, item: { type: "agentMessage", id: msgId, text: "", phase: null } })
      for (const delta of chunks) codex.notify("item/agentMessage/delta", { threadId, turnId, itemId: msgId, delta })
      codex.notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: msgId, text: chunks.join(""), phase: null, completedAtMs: Date.now() } })
      codex.notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { last: { totalTokens: 1000 }, modelContextWindow: 200_000 } })
      codex.notify("turn/completed", { threadId, turnId, turn: { id: turnId, items: [], itemsView: "full", status: "completed", error: null, startedAt: 100, completedAt: 101, durationMs: 10 } })
    },
    async emitLoneSurrogateDelta(rawChunk) {
      await ensureStarted()
      const msgId = `msg-${seq++}`
      codex.notify("item/started", { threadId, turnId, item: { type: "agentMessage", id: msgId, text: "", phase: null } })
      codex.notify("item/agentMessage/delta", { threadId, turnId, itemId: msgId, delta: rawChunk })
      codex.notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: msgId, text: rawChunk, phase: null, completedAtMs: Date.now() } })
      codex.notify("turn/completed", { threadId, turnId, turn: { id: turnId, items: [], itemsView: "full", status: "completed", error: null, startedAt: 100, completedAt: 101, durationMs: 10 } })
    },
    async emitToolStartAndComplete(command, output) {
      await ensureStarted()
      const cmdId = `cmd-${seq++}`
      codex.notify("item/started", { threadId, turnId, item: { type: "commandExecution", id: cmdId, command, cwd: DIR, processId: null, status: "inProgress", aggregatedOutput: null, exitCode: null } })
      await until(() => reduceThreadEvents(events).items.some((i) => i.type === "tool" && i.id === cmdId))
      codex.notify("item/completed", { threadId, turnId, item: { type: "commandExecution", id: cmdId, command, cwd: DIR, processId: null, status: "completed", aggregatedOutput: output, exitCode: 0 } })
    },
    async emitPermissionRequest() {
      await ensureStarted()
      const rpcId = `req-${seq++}`
      const approvalId = `apr-${seq++}`
      codex.ask(rpcId, "item/commandExecution/requestApproval", { threadId, turnId, itemId: `cmd-${seq++}`, approvalId, command: "ls", cwd: DIR, reason: "Need approval" })
      const settled = until(() => codex.reply(rpcId) !== undefined).then(() => codex.reply(rpcId))
      return { requestId: approvalId, settled }
    },
    async emitQuestionRequest() {
      await ensureStarted()
      const rpcId = `qrpc-${seq++}`
      const itemId = `qitem-${seq++}`
      codex.ask(rpcId, "item/tool/requestUserInput", { threadId, turnId, itemId, questions: [{ id: "q1", header: "H", question: "Pick?", options: [{ label: "A", description: "" }] }] })
      const settled = until(() => codex.reply(rpcId) !== undefined).then(() => codex.reply(rpcId))
      return { requestId: itemId, settled }
    },
    async finishRunningTurn(stopped = false) {
      codex.notify("turn/completed", { threadId, turnId, turn: { id: turnId, items: [], itemsView: "full", status: stopped ? "interrupted" : "completed", error: null, startedAt: 100, completedAt: 101, durationMs: 10 } })
    },
    async acknowledgeInterrupt() {
      await ensureStarted()
      await until(() => codex.sent("turn/interrupt").length > 0)
      codex.notify("turn/completed", { threadId, turnId, turn: { id: turnId, items: [], itemsView: "full", status: "interrupted", error: null, startedAt: 100, completedAt: 101, durationMs: 10 } })
    },
    async acceptOrDropSteer(mode) {
      await ensureStarted()
      await until(() => codex.sent("turn/steer").length > 0)
      const params = codex.sent("turn/steer").at(-1) as { clientUserMessageId: string }
      if (mode === "take") {
        const um = { type: "userMessage", id: `um-s-${seq++}`, clientId: params.clientUserMessageId, content: [{ type: "text", text: "delivered steer" }] }
        codex.notify("item/started", { threadId, turnId, item: um })
        codex.notify("item/completed", { threadId, turnId, item: um })
        codex.notify("turn/completed", { threadId, turnId, turn: { id: turnId, items: [], itemsView: "full", status: "completed", error: null, startedAt: 100, completedAt: 101, durationMs: 10 } })
      }
    },
    async simulateCrash() {
      await ensureStarted()
      codex.hangUp()
    },
    emitLateNoiseAfterClose() {
      try {
        codex.notify("item/agentMessage/delta", { threadId, turnId, itemId: "late", delta: "noise" })
      } catch {
      }
    },
    cleanup() {
      session.close()
      server.close()
      store.close()
    },
  }
}

function makeAntigravityHarness(opts?: { readonly resume?: string; readonly permissionMode?: "default" | "bypassPermissions" }): DriverContractHarness {
  const store = new LoopStore(":memory:")
  const events: ThreadEvent[] = []
  const sessionIds: string[] = []
  const unsent: QueuedMessage[][] = []
  let lost = 0
  const sid = opts?.resume ?? "s1"

  const agent = fakeAcpAgent({
    ...(opts?.resume === "missing-session-id"
      ? {
          "session/resume": () => {
            throw { code: -32002, message: "Session not found: missing-session-id" }
          },
          "session/load": () => {
            throw { code: -32002, message: "Session not found: missing-session-id" }
          },
        }
      : {}),
  })
  const hooks: AntigravityHooks = {
    launch: () => agent.process,
    connect: { clientInfo: { name: "contract", version: "0.0.0" } },
    modeId: (mode) => (mode === "bypassPermissions" ? "never-ask" : "default"),
    tools: acpToolReader,
    isQuestion: (request) => request.toolCall.toolCallId.startsWith("interaction_"),
    sessionGone: (error, missingId) => error.code === -32002 && error.reason === `Session not found: ${missingId}`,
    signedOut: () => "signed out",
    learn: () => {},
  }
  const sessionConfig: DriverSessionConfig = {
    settings: { agent: "antigravity", model: String(FAKE_OPTIONS[0]!.currentValue), permissionMode: opts?.permissionMode ?? "default" },
    ...(opts?.resume ? { resume: opts.resume } : {}),
    onSessionId: (id) => sessionIds.push(id),
    onSessionLost: () => lost++,
    onUnsent: (msgs) => unsent.push([...msgs]),
  }
  const session = new SessionRunner(
    (emit, cfg) => new AntigravitySession(DIR, emit, cfg, hooks),
    (event) => events.push(event),
    sessionConfig,
    store.recorder("antigravity", DIR, sessionConfig),
  )

  const ensurePrompt = async (count = 1) => {
    await until(() => agent.sent("session/prompt").length >= count)
    if (opts?.resume !== "missing-session-id") await until(() => sessionIds.length > 0)
  }

  let seq = 1
  return {
    session,
    events,
    store,
    sessionIds,
    unsent,
    reducedItems: () => reduceThreadEvents(events).items,
    sessionLostCount: () => lost,
    async completeTurnWithTextAndThought(thoughtText, chunks) {
      await ensurePrompt()
      agent.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: thoughtText } }, sid)
      for (const chunk of chunks) {
        agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } }, sid)
      }
      agent.update({ sessionUpdate: "usage_update", used: 1000, size: 200_000 }, sid)
      agent.endTurn("end_turn")
    },
    async emitLoneSurrogateDelta(rawChunk) {
      await ensurePrompt()
      agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: rawChunk } }, sid)
      agent.endTurn("end_turn")
    },
    async emitToolStartAndComplete(command, output) {
      await ensurePrompt()
      const callId = `tc-${seq++}`
      agent.update({ sessionUpdate: "tool_call", toolCallId: callId, title: `Run ${command}`, kind: "execute", status: "in_progress", rawInput: { command } }, sid)
      await until(() => reduceThreadEvents(events).items.some((i) => i.type === "tool" && i.id === callId))
      agent.update({ sessionUpdate: "tool_call_update", toolCallId: callId, status: "completed", content: [{ type: "content", content: { type: "text", text: output } }] }, sid)
    },
    async emitPermissionRequest() {
      await ensurePrompt()
      const callId = `perm-${seq++}`
      const settled = agent.request("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: callId, title: "Run ls", kind: "execute", rawInput: { command: "ls" } },
        options: [
          { optionId: "allow", kind: "allow_once", name: "Allow" },
          { optionId: "deny", kind: "reject_once", name: "Deny" },
        ],
      })
      return { requestId: callId, settled }
    },
    async emitQuestionRequest() {
      await ensurePrompt()
      const callId = `interaction_${seq++}`
      const settled = agent.request("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: callId, title: "Pick?", kind: "other" },
        options: [{ optionId: "opt-a", kind: "allow_once", name: "A" }],
      })
      return { requestId: callId, settled }
    },
    async finishRunningTurn(stopped = false) {
      agent.endTurn(stopped ? "cancelled" : "end_turn")
    },
    async acknowledgeInterrupt() {
      await ensurePrompt()
      await until(() => agent.sent("session/cancel").length > 0)
      agent.endTurn("cancelled")
    },
    async acceptOrDropSteer(mode) {
      await ensurePrompt(2)
      if (mode === "take") {
        agent.update({ sessionUpdate: "usage_update", used: 100, size: 1000 }, sid)
        agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Steered reply" } }, sid)
        agent.endTurn("end_turn")
        agent.endTurn("end_turn", 0)
      }
    },
    async simulateCrash() {
      await ensurePrompt()
      agent.die("crashed", 1)
    },
    emitLateNoiseAfterClose() {
      agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } }, sid)
    },
    cleanup() {
      session.close()
      store.close()
    },
  }
}

function probeDriver(make: (host: DriverHost) => Driver, signOut: () => void): DriverProbe {
  let known: DriverReading = {}
  const presenter = { serverName: "comet", visual: () => undefined, opened: () => undefined, summary: () => undefined, label: (tool: string) => tool }
  const driver = make({ coreVersion: "0.0.0", presenter, compactIdle: () => false, publish: (reading) => void (known = { ...known, ...reading }) })
  return { driver, known: () => known, signOut }
}

function claudeDriver() {
  let signedIn = true
  const answers = {
    initializationResult: async () => ({ models: [], account: signedIn ? { email: "ada@example.com", subscriptionType: "max" } : { tokenSource: "none" } }),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 40, resets_at: null } } }),
  }
  const probe = async (_dir: string, read: (running: Query) => Promise<unknown>) => read(answers as unknown as Query)
  return probeDriver((host) => claudeAgent(host, { probe: probe as never }), () => (signedIn = false))
}

function codexDriver() {
  const codex = fakeAppServer()
  codex.answer("account/read", { account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null }, requiresOpenaiAuth: true })
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("config/read", { config: {}, layers: null })
  codex.answer("account/rateLimits/read", { rateLimits: { limitId: "codex", primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: null }, secondary: null } })
  return probeDriver((host) => codexAgent(host, codex.launch, { checkForUpdate: () => new Promise(() => {}) }), () => codex.answer("account/read", { account: null, requiresOpenaiAuth: true }))
}

function antigravityDriver() {
  let signedIn = true
  const usage = { status: "SUCCESS", command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.6 }] }] } } }
  const agy = join(tempFolder("contract-agy"), "agy")
  writeFileSync(agy, `#!/bin/sh\necho '${JSON.stringify(usage)}'\n`, { mode: 0o755 })
  const saved = process.env.COMET_ANTIGRAVITY
  process.env.COMET_ANTIGRAVITY = agy
  const restore = () => { if (saved === undefined) delete process.env.COMET_ANTIGRAVITY; else process.env.COMET_ANTIGRAVITY = saved }
  return { ...probeDriver((host) => antigravityAgent(host, { hasSignIn: async () => signedIn }), () => (signedIn = false)), cleanup: restore }
}

defineDriverContract("claude", { open: makeClaudeHarness, openDriver: claudeDriver })
defineDriverContract("codex", { open: makeCodexHarness, openDriver: codexDriver })
defineDriverContract("antigravity", { open: makeAntigravityHarness, openDriver: antigravityDriver })
