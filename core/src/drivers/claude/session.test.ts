import { expect, jest, test } from "bun:test"
import type { CanUseTool, McpSetServersResult, Options, Query, SDKMessage, SDKUserMessage, SessionCronSummary } from "@anthropic-ai/claude-agent-sdk"
import type { RunSettings, ThreadEvent, ThreadItem } from "@comet/protocol"
import type { DriverSessionConfig } from "../../engine/driver"
import { until } from "../../test-support"
import { mcpOptions } from "./runtime"
import { SessionRuns, startRun } from "../../engine/run"
import { SessionRunner } from "../../engine/session"
import { WAKE_LIMIT_MS } from "./subagents"
import { ClaudeSession } from "./session"

process.env.COMET_CLAUDE ||= "/usr/bin/true"

const DIR = "/work/app"
const SETTINGS: RunSettings = { agent: "claude", model: "default", permissionMode: "default" }

class FakeQuery implements AsyncIterable<SDKMessage> {
  interrupts = 0
  closed = false
  private messages: SDKMessage[] = []
  private failure?: Error
  private ended = false
  private waiting?: { resolve: (result: IteratorResult<SDKMessage>) => void; reject: (error: Error) => void }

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

  fail(error: Error) {
    const waiting = this.waiting
    this.waiting = undefined
    if (waiting) waiting.reject(error)
    else this.failure = error
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: () => {
        const message = this.messages.shift()
        if (message) return Promise.resolve({ value: message, done: false })
        if (this.failure) return Promise.reject(this.failure)
        if (this.ended) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve, reject) => (this.waiting = { resolve, reject }))
      },
    }
  }

  async interrupt() {
    this.interrupts++
  }
  readonly calls: unknown[][] = []
  rewound: { canRewind: boolean; error?: string } = { canRewind: true }
  failsOnClose = false
  async setModel(model?: string) {
    this.calls.push(["setModel", model])
  }
  async applyFlagSettings(flags: object) {
    this.calls.push(["applyFlagSettings", flags])
  }
  async setPermissionMode(mode: string) {
    this.calls.push(["setPermissionMode", mode])
  }
  async stopTask(id: string) {
    this.calls.push(["stopTask", id])
  }
  readonly backgroundReply = Promise.withResolvers<boolean>()
  async backgroundTasks(toolUseId?: string) {
    this.calls.push(["backgroundTasks", toolUseId])
    return this.backgroundReply.promise
  }
  readonly mcpReply = Promise.withResolvers<McpSetServersResult>()
  initFailure?: Error
  async initializationResult() {
    if (this.initFailure) throw this.initFailure
    return {}
  }
  async setMcpServers(servers: object) {
    this.calls.push(["setMcpServers", servers])
    return this.mcpReply.promise
  }
  async rewindFiles(messageId: string) {
    this.calls.push(["rewindFiles", messageId])
    return this.rewound
  }
  async getContextUsage() {
    return { percentage: 10, totalTokens: 20_000, maxTokens: 200_000 }
  }
  close() {
    this.closed = true
    if (this.failsOnClose) this.fail(new Error("Claude Code was closed"))
    else this.end()
  }
}

interface SetupOptions {
  idleMs?: number
  ephemeral?: boolean
  reportsIdle?: boolean
  outputSchema?: Record<string, unknown>
  tools?: DriverSessionConfig["tools"]
  settings?: RunSettings
  resumeAt?: string
  compactIdle?: boolean
  requestLimitMs?: number
  backgroundMoveMs?: number
  codeFile?: () => Promise<string | undefined>
  initError?: Error
}

function setup(resume?: string, onUnsent?: DriverSessionConfig["onUnsent"], { idleMs, ephemeral, reportsIdle, outputSchema, tools, settings = SETTINGS, resumeAt, compactIdle = false, requestLimitMs, backgroundMoveMs, codeFile = async () => "/versions/1", initError }: SetupOptions = {}) {
  const events: ThreadEvent[] = []
  const queries: FakeQuery[] = []
  const run = ({ prompt, options }: { prompt?: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    const running = new FakeQuery(options ?? {}, prompt)
    if (initError) running.initFailure = initError
    queries.push(running)
    return running as unknown as Query
  }
  const renames: string[] = []
  const moves: string[] = []
  const modes: string[] = [], approved: number[] = []
  const sessionIds: (string | undefined)[] = []
  const rateLimits: unknown[] = []
  let signedOut = 0
  let resumedAt = 0
  const session = new ClaudeSession(
    DIR,
    (event) => void events.push(event),
    {
      settings,
      ...(resume ? { resume } : {}),
      ...(resumeAt ? { resumeAt, onResumedAt: () => void resumedAt++ } : {}),
      onSessionId: (id) => void sessionIds.push(id),
      onSessionLost: () => void sessionIds.push(undefined),
      onRenamed: (title) => void renames.push(title),
      onMoved: (dir) => void moves.push(dir),
      onModeChanged: (mode, planApproved) => { if (planApproved) approved.push(modes.length); modes.push(mode) },
      ...(onUnsent ? { onUnsent } : {}),
      ...(ephemeral ? { ephemeral } : {}),
      ...(reportsIdle ? { reportsIdle } : {}),
      ...(outputSchema ? { outputSchema } : {}),
      ...(tools ? { tools } : {}),
      onRateLimit: (info) => void rateLimits.push(info),
      onSignedOut: () => void signedOut++,
      compactIdle: () => compactIdle,
    },
    { runQuery: run as never, idleMs, requestLimitMs, codeFile, backgroundMoveMs },
  )
  const items = () => events.flatMap((event) => (event.kind === "item" ? [event.item] : []))
  const results = () => items().filter((item): item is Extract<ThreadItem, { type: "result" }> => item.type === "result")
  const statuses = () => events.flatMap((event) => (event.kind === "status" ? [event.busy] : []))
  const contexts = () => events.filter((event) => event.kind === "context")
  return { session, events, queries, items, results, statuses, contexts, renames, moves, modes, approved, sessionIds, rateLimits, resumedAt: () => resumedAt, signedOut: () => signedOut }
}

async function started(s: ReturnType<typeof setup>) {
  s.session.send("Hello")
  await until(() => s.queries.length > 0)
  return s.queries.at(-1)!
}

const result = (uuid: string, extra: object = {}) => ({ type: "result", subtype: "success", uuid, session_id: "s1", duration_ms: 5, is_error: false, ...extra })

test("a message starts a turn and its result ends it", async () => {
  const s = setup()
  const running = await started(s)
  expect(s.items()[0]).toMatchObject({ type: "user", text: "Hello" })
  expect(s.statuses()).toEqual([true])
  expect(s.session.busy).toBe(true)

  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  expect(s.statuses()).toEqual([true, false])
  expect(s.session.busy).toBe(false)
  expect(s.results()).toEqual([{ type: "result", id: "r1", durationMs: 5, isError: false }])
})

test("asks Claude Code for output that follows a schema, and puts it on the turn's result", async () => {
  const schema = { type: "object", properties: { title: { type: "string" } } }
  const s = setup(undefined, undefined, { outputSchema: schema })
  const running = await started(s)
  expect(running.options.outputFormat).toEqual({ type: "json_schema", schema })
  running.push(result("r1", { structured_output: { title: "Guide" } }))
  await until(() => s.results().length === 1)
  expect(s.results()).toEqual([{ type: "result", id: "r1", durationMs: 5, isError: false, output: { title: "Guide" } }])

  const plain = await started(setup())
  expect(plain.options.outputFormat).toBeUndefined()
})

test("connects Claude Code to Comet's tools, with time for a handed-off task, before it reads the first message", async () => {
  const autoApprovedTools = ["list_agents", "delegate", "show", "move_to_worktree", "open_file", "open_diff", "mcp_search", "mcp_describe"]
  const tools = { name: "comet", url: "http://127.0.0.1:4000/mcp", authorization: "Bearer t", timeoutMs: 3_900_000, autoApprovedTools, instructions: "Hand work to other agents." }
  const running = await started(setup(undefined, undefined, { tools }))
  expect(running.options.mcpServers).toEqual(mcpOptions({}).mcpServers)
  expect(running.options.strictMcpConfig).toBe(mcpOptions({}).strictMcpConfig)
  expect(running.options.env?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false")
  expect(JSON.stringify(running.options)).not.toContain("Bearer t")
  await until(() => running.calls.length > 0)
  expect(running.calls).toEqual([["setMcpServers", { comet: { type: "http", url: tools.url, headers: { Authorization: "Bearer t" }, timeout: 3_900_000 } }]])
  const first = inbox(running, 1)
  let read = false
  void first.then(() => (read = true))
  await Bun.sleep(5)
  expect(read).toBe(false)
  running.mcpReply.resolve({ added: ["comet"], removed: [], errors: {} })
  expect(await first).toHaveLength(1)
  const expectedAllowed = autoApprovedTools.map((name) => `mcp__comet__${name}`)
  expect(running.options.allowedTools).toEqual(expectedAllowed)
  expect(running.options.allowedTools).not.toContain("mcp__comet__mcp_call")
  expect(running.options.allowedTools).not.toContain("mcp__comet__mcp_read_resource")
  expect(running.options.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: "Hand work to other agents." })
})

test("warns when connecting Comet's tools fails or reports server errors, and still unblocks the prompt", async () => {
  const tools = { name: "comet", url: "http://127.0.0.1:4000/mcp", authorization: "Bearer t", timeoutMs: 3_900_000, autoApprovedTools: ["show"], instructions: "" }

  const rejected = setup(undefined, undefined, { tools })
  const rQuery = await started(rejected)
  rQuery.mcpReply.reject(new Error("socket closed"))
  expect(await inbox(rQuery, 1)).toHaveLength(1)
  expect(rejected.items().find((i) => i.type === "notice")).toMatchObject({ type: "notice", warning: true, text: "Comet could not connect its tools to Claude Code: socket closed" })

  const errored = setup(undefined, undefined, { tools })
  const eQuery = await started(errored)
  eQuery.mcpReply.resolve({ added: [], removed: [], errors: { comet: "connection refused" } })
  expect(await inbox(eQuery, 1)).toHaveLength(1)
  expect(errored.items().find((i) => i.type === "notice")).toMatchObject({ type: "notice", warning: true, text: "Comet could not connect its tools to Claude Code: connection refused" })

  const closed = setup(undefined, undefined, { tools })
  const cQuery = await started(closed)
  closed.session.close()
  cQuery.mcpReply.reject(new Error("after close"))
  await Bun.sleep(10)
  expect(closed.items().filter((i) => i.type === "notice")).toEqual([])

  const initFailed = setup(undefined, undefined, { tools, initError: new Error("cli crashed") })
  const fQuery = await started(initFailed)
  expect(await inbox(fQuery, 1)).toHaveLength(1)
  expect(initFailed.items().filter((i) => i.type === "notice")).toEqual([])
})

test("starts Claude Code with streamed replies, subagent text, file copies and every permission mode on offer", async () => {
  const running = await started(setup())
  expect(running.options).toMatchObject({
    cwd: DIR,
    includePartialMessages: true,
    forwardSubagentText: true,
    agentProgressSummaries: true,
    allowDangerouslySkipPermissions: true,
    enableFileCheckpointing: true,
    supportedDialogKinds: ["resume_return"],
    permissionMode: "default",
  })
  expect(running.options.systemPrompt).toEqual({ type: "preset", preset: "claude_code" })
  expect(running.options.persistSession).toBeUndefined()
  expect(running.options.settings).toEqual({ fastMode: false, showThinkingSummaries: true, useAutoModeDuringPlan: false })
  expect(running.options.thinking).toBeUndefined()
  expect(running.options.allowedTools).toBeUndefined()
  expect(running.options.disallowedTools).toEqual(["PushNotification"])
  expect(running.options.additionalDirectories).toBeUndefined()
})

test("starts Claude Code at the tab's model, effort and speed", async () => {
  const running = await started(setup(undefined, undefined, { settings: { ...SETTINGS, model: "opus", effort: "high", fast: true } }))
  expect(running.options).toMatchObject({ model: "opus", effort: "high", settings: { fastMode: true, showThinkingSummaries: true, useAutoModeDuringPlan: false } })
})

test("a change of settings reaches a running Claude Code, a cleared effort goes back to the model's own, and a cleared speed to standard", async () => {
  const s = setup()
  await s.session.configure({ ...SETTINGS, model: "opus" })
  const running = await started(s)
  expect(running.options.model).toBe("opus")
  expect(running.calls).toEqual([])

  await s.session.configure({ ...SETTINGS, model: "opus", effort: "high", fast: true, permissionMode: "acceptEdits" })
  await s.session.configure(SETTINGS)
  expect(running.calls).toEqual([
    ["setModel", "opus"],
    ["applyFlagSettings", { effortLevel: "high", fastMode: true }],
    ["setPermissionMode", "acceptEdits"],
    ["setModel", undefined],
    ["applyFlagSettings", { effortLevel: null, fastMode: false }],
    ["setPermissionMode", "default"],
  ])
})

test("after an update replaced Claude Code, a new model closes the idle process, and the next message starts the new one with it", async () => {
  let version = "/versions/1"
  const s = setup(undefined, undefined, { codeFile: async () => version })
  const running = await started(s)
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  version = "/versions/2"
  await s.session.configure({ ...SETTINGS, permissionMode: "acceptEdits" })
  expect(running.closed).toBe(false)
  await s.session.configure({ ...SETTINGS, model: "opus" })
  expect(running.closed).toBe(true)
  expect(running.calls).toEqual([
    ["setModel", undefined],
    ["applyFlagSettings", { effortLevel: null, fastMode: false }],
    ["setPermissionMode", "acceptEdits"],
  ])
  s.session.send("Again")
  await until(() => s.queries.length === 2)
  expect(s.queries[1]!.options.model).toBe("opus")
})

test("after an update, a new model goes to a busy process, whose turn would end with it", async () => {
  let version = "/versions/1"
  const s = setup(undefined, undefined, { codeFile: async () => version })
  const running = await started(s)
  version = "/versions/2"
  await s.session.configure({ ...SETTINGS, model: "opus" })
  expect(running.closed).toBe(false)
  expect(running.calls[0]).toEqual(["setModel", "opus"])
})

test("resumes at a rewound message for the next turn only, and says so once", async () => {
  const s = setup("s1", undefined, { resumeAt: "m1", idleMs: IDLE_MS })
  const first = await started(s)
  expect(first.options).toMatchObject({ resume: "s1", resumeSessionAt: "m1" })
  first.push(result("r1"))
  await until(() => s.statuses().length === 2)
  expect(s.resumedAt()).toBe(1)

  await until(() => first.closed)
  s.session.send("Again")
  await until(() => s.queries.length === 2)
  const second = s.queries[1]!
  expect(second.options.resume).toBe("s1")
  expect(second.options.resumeSessionAt).toBeUndefined()
  second.push(result("r2"))
  await until(() => s.statuses().length === 4)
  expect(s.resumedAt()).toBe(1)

  const fresh = await started(setup(undefined, undefined, { resumeAt: "m1" }))
  expect(fresh.options.resumeSessionAt).toBeUndefined()
})

test("a rewound thread keeps its new turn when the session closes as that turn ends", async () => {
  let resumedAt = 0
  const running = Promise.withResolvers<FakeQuery>()
  const runQuery = ({ prompt, options }: { prompt?: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    const query = new FakeQuery(options ?? {}, prompt)
    running.resolve(query)
    return query as unknown as Query
  }
  const session: SessionRunner = new SessionRunner(
    (emit, config) => new ClaudeSession(DIR, emit, { ...config, onRateLimit: () => {}, compactIdle: () => false }, { runQuery: runQuery as never }),
    (event) => { if (event.kind === "status" && !event.busy) session.close() },
    { settings: SETTINGS, resume: "s1", resumeAt: "m1", onResumedAt: () => void resumedAt++, onSessionId: () => {} },
  )
  session.send("Hello")
  const query = await running.promise
  query.push(result("r1"))
  await until(() => query.closed)
  expect(resumedAt).toBe(1)
})

test("a rewound thread goes on from its new turn once the agent replies in it, even if Claude Code then exits", async () => {
  const reply = (parent: string | null) => ({ type: "assistant", uuid: crypto.randomUUID(), session_id: "s1", parent_tool_use_id: parent, message: { id: crypto.randomUUID(), content: [{ type: "text", text: "On it" }] } })
  const s = setup("s1", undefined, { resumeAt: "m1" })
  const first = await started(s)
  first.push(reply("t1"))
  first.push({ type: "rate_limit_event", rate_limit_info: {} })
  await until(() => s.rateLimits.length === 1)
  expect(s.resumedAt()).toBe(0)
  first.push(reply(null))
  await until(() => s.resumedAt() === 1)
  expect(s.session.busy).toBe(true)

  first.fail(new Error("Claude Code exited"))
  await until(() => !s.session.busy)
  s.session.send("Again")
  await until(() => s.queries.length === 2)
  expect(s.queries[1]!.options).toMatchObject({ resume: "s1" })
  expect(s.queries[1]!.options.resumeSessionAt).toBeUndefined()
})

test("a rewound thread still resumes at the rewind when Claude Code exits before it replies", async () => {
  const s = setup("s1", undefined, { resumeAt: "m1" })
  const first = await started(s)
  first.fail(new Error("Claude Code exited"))
  await until(() => !s.session.busy)
  expect(s.resumedAt()).toBe(0)
  s.session.send("Again")
  await until(() => s.queries.length === 2)
  expect(s.queries[1]!.options.resumeSessionAt).toBe("m1")
})

test("Claude Code's question about compacting an idle thread is answered by the setting, and no other dialog shows", async () => {
  for (const compactIdle of [true, false]) {
    const running = await started(setup(undefined, undefined, { compactIdle }))
    const dialog = running.options.onUserDialog!
    const options = { signal: new AbortController().signal } as never
    expect(await dialog({ dialogKind: "resume_return" } as never, options)).toEqual({ behavior: "completed", result: compactIdle ? "compact" : "continue" })
    expect(await dialog({ dialogKind: "other" } as never, options)).toEqual({ behavior: "cancelled" })
  }
})

test("passes on each plan rate-limit update, and nothing from other frames", async () => {
  const s = setup()
  const running = await started(s)
  const info = { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.9 }
  running.push({ type: "rate_limit_event", rate_limit_info: info, uuid: "rl1", session_id: "s1" })
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  expect(s.rateLimits).toStrictEqual([info])
})

test("says the account is signed out when Claude Code could not authenticate the thread's request, and not a subagent's", async () => {
  const s = setup()
  const running = await started(s)
  const failed = (parent: string | null) => ({ type: "assistant", uuid: crypto.randomUUID(), session_id: "s1", parent_tool_use_id: parent, error: "authentication_failed", message: { model: "<synthetic>", content: [{ type: "text", text: "Not logged in" }] } })
  running.push(failed("call1"))
  running.push(failed(null))
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  expect(s.signedOut()).toBe(1)
})

test("stops the background commands it names in Claude Code, and none before Claude Code runs", async () => {
  const s = setup()
  await s.session.stopTasks(["b0"])
  const running = await started(s)
  await s.session.stopTasks(["b1", "b2"])
  expect(running.calls).toEqual([
    ["stopTask", "b1"],
    ["stopTask", "b2"],
  ])
})

test("restoring files opens Claude Code without a message, and says why Claude Code could not restore them", async () => {
  const s = setup()
  await s.session.restoreFiles("m1")
  expect(s.queries).toHaveLength(1)
  const running = s.queries[0]!
  expect(running.calls).toEqual([["rewindFiles", "m1"]])
  expect(s.events).toEqual([])

  running.rewound = { canRewind: false, error: "That message is too old." }
  await expect(s.session.restoreFiles("m2")).rejects.toThrow("That message is too old.")
  running.rewound = { canRewind: false }
  await expect(s.session.restoreFiles("m3")).rejects.toThrow("Claude Code kept no copies of the files from that message.")
  expect(s.queries).toHaveLength(1)
})

test("restoring files in a closed session says Claude Code did not start", async () => {
  const s = setup()
  s.session.close()
  await expect(s.session.restoreFiles("m1")).rejects.toThrow("Claude Code did not start, so Comet could not restore the files.")
})

test("a turn Claude Code starts after a background task makes the tab busy until it ends", async () => {
  const s = setup()
  const running = await started(s)
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  running.push({ type: "system", subtype: "task_notification", uuid: "tn1", session_id: "s1", task_id: "b1", status: "completed", summary: "Background command completed" })
  running.push({ type: "system", subtype: "init", uuid: "i2", session_id: "s1", model: "claude-opus-5-5" })
  await until(() => s.statuses().length === 3)
  expect(s.session.busy).toBe(true)
  expect(s.items().at(-1)).toMatchObject({ type: "user", text: "Background command completed", selfStarted: true })

  running.push(result("r2", { origin: { kind: "task-notification" } }))
  await until(() => s.statuses().length === 4)
  expect(s.statuses()).toEqual([true, false, true, false])
})

for (const reason of ["aborted_streaming", "aborted_tools"]) {
  test(`a steered message that cuts the turn's step (${reason}) keeps the turn going and hides that step's result`, async () => {
    const s = setup()
    const running = await started(s)
    s.session.steer("Also check the tests")
    expect(s.items().at(-1)).toMatchObject({ type: "user", text: "Also check the tests", steered: true })

    const content = [
      { type: "text", text: "Running the tests." },
      { type: "tool_use", id: "call1", name: "Bash", input: { command: "npm test" } },
    ]
    running.push({ type: "assistant", uuid: "a1", session_id: "s1", parent_tool_use_id: null, message: { content } })
    running.push(result("cut", { terminal_reason: reason }))
    running.push(result("r2"))
    await until(() => s.statuses().length === 2)
    expect(s.results().map((found) => found.id)).toEqual(["r2"])
    expect(s.statuses()).toEqual([true, false])
    expect(s.items().some((item) => item.type === "text" && !!item.interrupted)).toBe(reason === "aborted_streaming")
  })
}

test("a steered message that cuts a streaming reply marks that reply as cut short", async () => {
  const s = setup()
  const running = await started(s)
  const stream = (event: object) => ({ type: "stream_event", uuid: "a1", session_id: "s1", parent_tool_use_id: null, event })
  running.push(stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }))
  running.push(stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "I will rewrite the" } }))
  await until(() => s.events.some((event) => event.kind === "text.delta"))
  s.session.steer("Stop, use the old API")

  running.push(result("cut", { terminal_reason: "aborted_streaming" }))
  await until(() => s.items().some((item) => item.type === "text" && item.done))
  expect(s.items().at(-1)).toMatchObject({ type: "text", id: "a1", text: "I will rewrite the", done: true, interrupted: true, interruptedReason: "steered" })
})

test("a steered message that missed its turn keeps the tab busy for the next turn", async () => {
  const s = setup()
  const running = await started(s)
  s.session.steer("Also check the tests")

  running.push(result("r1", { terminal_reason: "completed" }))
  await until(() => s.results().length === 1)
  expect(s.statuses()).toEqual([true])
  expect(s.session.busy).toBe(true)

  running.push(result("r2"))
  await until(() => s.statuses().length === 2)
  expect(s.statuses()).toEqual([true, false])
})

test("a steered message that missed its turn moves after that turn's result, as the next turn's first message", async () => {
  const s = setup()
  const running = await started(s)
  s.session.steer("Now reply with just: second")
  const steer = s.items().at(-1)!
  expect(steer).toMatchObject({ steered: true, waiting: true })

  running.push(result("r1", { stop_reason: "end_turn", user_message_uuids: [s.items()[0]!.id] }))
  await until(() => s.results().length === 1)
  expect(s.events.slice(-3)).toEqual([
    { kind: "item", item: expect.objectContaining({ type: "result", id: "r1" }) },
    { kind: "items.remove", ids: [steer.id] },
    { kind: "item", item: { type: "user", id: steer.id, text: "Now reply with just: second", at: steer.type === "user" ? steer.at : 0 } },
  ])

  running.push({ type: "system", subtype: "init", uuid: "i2", session_id: "s1", model: "claude-haiku-5-5", user_message_uuids: [steer.id] })
  running.push(result("r2", { stop_reason: "end_turn", user_message_uuids: [steer.id] }))
  await until(() => s.statuses().length === 2)
  expect(s.items().filter((item) => item.id === steer.id)).toHaveLength(2)
  expect(s.statuses()).toEqual([true, false])
})

for (const echoedOn of ["an earlier frame", "the result"] as const) {
  test(`a steered message Claude Code read inside the turn, echoed on ${echoedOn}, ends the turn with its result`, async () => {
    const unsent: unknown[] = []
    const s = setup(undefined, (messages) => void unsent.push(...messages))
    const running = await started(s)
    const first = s.items()[0]!
    s.session.steer("Ask Gemini anyway")
    const steer = s.items().at(-1)!
    const read = { user_message_uuids: [first.id, steer.id] }
    if (echoedOn === "an earlier frame") running.push({ type: "assistant", uuid: "a1", session_id: "s1", parent_tool_use_id: null, ...read, message: { content: [] } })
    running.push(result("r1", { terminal_reason: "completed", ...(echoedOn === "the result" ? read : {}) }))
    await until(() => s.statuses().length === 2)
    expect(s.statuses()).toEqual([true, false])
    expect(s.session.busy).toBe(false)
    expect(s.events.some((event) => event.kind === "items.remove")).toBe(false)
    s.session.close()
    expect(unsent).toEqual([])
  })
}

test("of two steered messages, only the one Claude Code did not read moves to the next turn", async () => {
  const s = setup()
  const running = await started(s)
  const first = s.items()[0]!
  s.session.steer("Read")
  const read = s.items().at(-1)!
  s.session.steer("Unread")
  const unread = s.items().at(-1)!

  running.push(result("r1", { terminal_reason: "completed", user_message_uuids: [first.id, read.id] }))
  await until(() => s.results().length === 1)
  expect(s.session.busy).toBe(true)
  expect(s.events.filter((event) => event.kind === "items.remove")).toEqual([{ kind: "items.remove", ids: [unread.id] }])

  running.push({ type: "system", subtype: "init", uuid: "i2", session_id: "s1", model: "claude-haiku-5-5", user_message_uuids: [unread.id] })
  running.push(result("r2", { user_message_uuids: [unread.id] }))
  await until(() => s.statuses().length === 2)
  expect(s.statuses()).toEqual([true, false])
})

test("a stop after Claude Code read a steered message ends the turn as stopped", async () => {
  const s = setup()
  const running = await started(s)
  const first = s.items()[0]!
  s.session.steer("Also check the tests")
  const steer = s.items().at(-1)!
  running.push({ type: "assistant", uuid: "a1", session_id: "s1", parent_tool_use_id: null, user_message_uuids: [first.id, steer.id], message: { content: [] } })
  await until(() => s.items().filter((item) => item.id === steer.id).length === 2)

  await s.session.interrupt()
  running.push(result("r1", { terminal_reason: "aborted_streaming" }))
  await until(() => s.statuses().length === 2)
  expect(s.session.busy).toBe(false)
  expect(s.results().at(-1)).toMatchObject({ id: "r1", stopped: true })
})

test("a /rename names the tab once its result arrives", async () => {
  const s = setup()
  const running = await started(s)
  running.push({ type: "system", subtype: "session_title_changed", title: "Probe title", uuid: "t1", session_id: "s1" })
  expect(s.renames).toEqual([])
  running.push(result("r1", { result: "Session renamed to: Probe title", local_command: "rename", num_turns: 0 }))
  await until(() => s.statuses().length === 2)
  expect(s.renames).toEqual(["Probe title"])

  s.session.send("Hi")
  running.push(result("r2"))
  await until(() => s.statuses().length === 4)
  expect(s.renames).toEqual(["Probe title"])
})

test("tells the tab a mode Claude Code switches to by itself, and no mode it only repeats", async () => {
  const s = setup()
  const running = await started(s)
  const status = (permissionMode: string) => running.push({ type: "system", subtype: "status", status: null, permissionMode, uuid: crypto.randomUUID(), session_id: "s1" })
  status("default")
  status("plan")
  status("acceptEdits")
  status("acceptEdits")
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  expect(s.modes).toEqual(["plan", "acceptEdits"])

  await s.session.configure({ ...SETTINGS, permissionMode: "bypassPermissions" })
  s.session.send("Hi")
  status("acceptEdits")
  status("bypassPermissions")
  running.push(result("r2"))
  await until(() => s.statuses().length === 4)
  expect(s.modes).toEqual(["plan", "acceptEdits"])
})

test("says that a mode came from an approved plan, and only then", async () => {
  const s = setup(undefined, undefined, { settings: { ...SETTINGS, permissionMode: "plan" } }), running = await started(s), ask = running.options.canUseTool as CanUseTool
  const status = (permissionMode: string) => running.push({ type: "system", subtype: "status", status: null, permissionMode, uuid: crypto.randomUUID(), session_id: "s1" })
  const plan = async (id: string, answer: "allow" | "decline") => { const asked = ask("ExitPlanMode", { plan: "Fix it." }, { signal: new AbortController().signal, toolUseID: id, requestId: id }); s.session.answerPermission(id, answer); return asked }
  await plan("p1", "decline")
  status("default")
  await until(() => s.modes.length === 1)
  status("plan")
  await until(() => s.modes.length === 2)
  const other = ask("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "b1", requestId: "b1" })
  expect(await plan("p2", "allow")).toMatchObject({ updatedPermissions: [{ type: "setMode", mode: "default" }] })
  s.session.answerPermission("b1", "allow")
  await other
  status("default")
  status("acceptEdits")
  await until(() => s.modes.length === 4)
  expect(s.modes).toEqual(["default", "plan", "default", "acceptEdits"])
  expect(s.approved).toEqual([2])
})

test("a Claude Code that starts below the Auto the tab asked for switches the tab to its mode, and says so once", async () => {
  const s = setup(undefined, undefined, { settings: { ...SETTINGS, permissionMode: "auto" } })
  const running = await started(s)
  const init = (uuid: string) => running.push({ type: "system", subtype: "init", uuid, session_id: "s1", model: "claude-opus-5-5", permissionMode: "default" })
  init("i1")
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  s.session.send("Again")
  init("i2")
  running.push(result("r2"))
  await until(() => s.statuses().length === 4)
  expect(s.modes).toEqual(["default"])
  const notices = s.items().filter((item) => item.type === "notice")
  expect(notices).toEqual([{ type: "notice", id: "i1:mode", text: "Claude Code did not start in Auto, so it asks before more of its actions. A setting may turn auto mode off, or the model may have none.", warning: true }])

  running.push({ type: "system", subtype: "status", status: null, permissionMode: "acceptEdits", uuid: "st-mode", session_id: "s1" })
  await until(() => s.modes.length === 2)
  await s.session.configure({ ...SETTINGS, model: "sonnet", permissionMode: "acceptEdits" })
  expect(running.calls.some((call) => call[0] === "setPermissionMode" && call[1] === "acceptEdits")).toBe(true)
  running.failsOnClose = true
  s.session.send("Trigger disconnect")
  running.close()
  await until(() => !s.session.busy)
  s.session.send("Reconnect")
  await until(() => s.queries[1] !== undefined)
  expect(s.queries[1]!.options.permissionMode).toBe("acceptEdits")
})

test("reports the folder Claude Code's worktree tools moved the session to, and no subagent's worktree", async () => {
  const s = setup()
  const running = await started(s)
  const call = (id: string, name: string) => ({ type: "assistant", uuid: `a-${id}`, session_id: "s1", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name, input: {} }] } })
  const done = (id: string, toolUseResult: object) => ({ type: "user", uuid: `u-${id}`, session_id: "s1", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: id, content: "done" }] }, tool_use_result: toolUseResult })
  running.push(call("t1", "Agent"))
  running.push(done("t1", { status: "completed", prompt: "Look", worktreePath: "/work/sub" }))
  running.push(call("t2", "EnterWorktree"))
  running.push(done("t2", { worktreePath: "/work/side", worktreeBranch: "side", message: "Entered" }))
  running.push(call("t3", "ExitWorktree"))
  running.push(done("t3", { action: "keep", originalCwd: "/work/app", worktreePath: "/work/side", message: "Left" }))
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  expect(s.moves).toEqual(["/work/side", "/work/app"])
})

test("an MCP elicitation Comet cannot show is cancelled, not declined", async () => {
  const s = setup()
  const running = await started(s)
  const elicit = running.options.onElicitation!
  expect(await elicit({ serverName: "linear", message: "Pick a team", mode: "form" } as never, { signal: new AbortController().signal, requestId: "e1" })).toEqual({ action: "cancel" })
})

async function backgroundWork(s: ReturnType<typeof setup>, running: FakeQuery) {
  running.push({ type: "system", subtype: "task_started", uuid: "ts1", session_id: "s1", task_id: "t1", tool_use_id: "call1", task_type: "local_agent", description: "Find tests", is_backgrounded: true })
  running.push({ type: "system", subtype: "background_tasks_changed", uuid: "bt1", session_id: "s1", tasks: [{ task_id: "b1", task_type: "local_bash", description: "npm run dev" }] })
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
}

const lastSubagent = (s: ReturnType<typeof setup>) => s.events.findLast((event) => event.kind === "subagent.meta" || event.kind === "subagent")
const lastBackground = (s: ReturnType<typeof setup>) => s.events.findLast((event) => event.kind === "background")

test("a stream that ends stops the subagents still running and empties the background commands", async () => {
  const s = setup()
  const running = await started(s)
  await backgroundWork(s, running)
  expect(lastSubagent(s)).toMatchObject({ subagent: { id: "t1", status: "running" } })

  running.end()
  await until(() => lastBackground(s)?.kind === "background" && !lastBackground(s)!.tasks.length)
  expect(lastSubagent(s)).toMatchObject({ subagent: { id: "t1", status: "stopped", endedAt: expect.any(Number) } })
})

test("a stream that ends between turns with a subagent running says so, and ends no turn", async () => {
  const s = setup()
  const running = await started(s)
  await backgroundWork(s, running)
  running.end()
  await until(() => s.items().some((item) => item.type === "error"))
  expect(s.items().at(-1)).toMatchObject({ type: "error", message: "Claude Code exited before its subagents finished." })
  expect(s.statuses()).toEqual([true, false])
})

test("a failure and a close stop the subagents still running and empty the background commands", async () => {
  for (const end of ["fail", "close"] as const) {
    const s = setup()
    const running = await started(s)
    await backgroundWork(s, running)
    if (end === "fail") running.fail(new Error("Claude Code exited"))
    else s.session.close()
    await until(() => {
      const last = lastSubagent(s)
      return (last?.kind === "subagent.meta" || last?.kind === "subagent") && last.subagent.status === "stopped"
    })
    expect(lastBackground(s)).toEqual({ kind: "background", tasks: [] })
  }
})

test("a steer reaches Claude Code after the tool calls in flight, so it cuts none of them short", async () => {
  const s = setup()
  const running = await started(s)
  s.session.steer("Also check the tests")
  const steer = s.items().at(-1)!
  expect((await inbox(running, 2))[1]).toEqual({ uuid: steer.id, content: "Also check the tests", priority: "next" })
})

async function foregroundSubagent(s: ReturnType<typeof setup>, running: FakeQuery) {
  running.push({ type: "system", subtype: "task_started", task_id: "t1", tool_use_id: "call1", task_type: "local_agent", description: "Find tests", is_backgrounded: false, session_id: "s1", uuid: "ts1" })
  await until(() => s.events.some((event) => event.kind === "subagent.meta" || event.kind === "subagent"))
}

test("a steer moves a foreground subagent to the background first, so it does not wait for the subagent to end", async () => {
  const s = setup()
  const running = await started(s)
  await foregroundSubagent(s, running)
  s.session.steer("Also check the tests")
  expect(running.calls).toContainEqual(["backgroundTasks", "call1"])
  let read: unknown[] | undefined
  void inbox(running, 2).then((messages) => (read = messages))
  await Bun.sleep(0)
  expect(read).toBeUndefined()
  running.backgroundReply.resolve(true)
  await until(() => read !== undefined)
  expect(read![1]).toMatchObject({ content: "Also check the tests", priority: "next" })
})

for (const answer of ["fails", "never answers"] as const) {
  test(`a steer still reaches Claude Code when moving its subagents to the background ${answer}`, async () => {
    const s = setup(undefined, undefined, { backgroundMoveMs: 10 })
    const running = await started(s)
    await foregroundSubagent(s, running)
    s.session.steer("Also check the tests")
    if (answer === "fails") running.backgroundReply.reject(new Error("background tasks are disabled"))
    expect((await inbox(running, 2))[1]).toMatchObject({ content: "Also check the tests", priority: "next" })
  })
}

test("a steered message waits until Claude Code takes it in", async () => {
  const s = setup()
  const running = await started(s)
  s.session.steer("Also check the tests")
  const steer = s.items().at(-1)!
  expect(steer).toMatchObject({ type: "user", steered: true, waiting: true })

  running.push({ type: "assistant", uuid: "a1", session_id: "s1", parent_tool_use_id: null, user_message_uuids: ["other"], message: { content: [] } })
  running.push({ type: "system", subtype: "init", uuid: "i2", session_id: "s1", model: "claude-opus-5-5", user_message_uuids: [steer.id] })
  await until(() => s.items().filter((item) => item.id === steer.id).length === 2)
  const taken = s.items().filter((item) => item.id === steer.id)
  expect(taken.at(-1)).toEqual({ type: "user", id: steer.id, text: "Also check the tests", at: expect.any(Number), steered: true })
})

test("a tool call that a stop cuts off shows as stopped, not failed", async () => {
  const s = setup()
  const running = await started(s)
  running.push({ type: "assistant", uuid: "a1", session_id: "s1", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "call1", name: "Bash", input: { command: "sleep 20" } }] } })
  await s.session.interrupt()
  const content = [{ type: "tool_result", tool_use_id: "call1", is_error: true, content: "The user doesn't want to proceed with this tool use." }]
  running.push({ type: "user", uuid: "u2", session_id: "s1", parent_tool_use_id: null, message: { role: "user", content }, tool_result_meta: [{ id: "call1", non_execution_kind: "user-rejected" }] })
  await until(() => s.items().some((item) => item.type === "tool" && !!item.result))
  expect(s.items().at(-1)).toMatchObject({ type: "tool", id: "call1", label: "Stopped sleep", result: { isError: true, stopped: true } })
})

test("a tool call that fails without a stop shows as failed", async () => {
  const s = setup()
  const running = await started(s)
  running.push({ type: "assistant", uuid: "a1", session_id: "s1", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "call1", name: "Bash", input: { command: "npm test" } }] } })
  running.push({ type: "user", uuid: "u2", session_id: "s1", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call1", is_error: true, content: "1 failed" }] } })
  await until(() => s.items().some((item) => item.type === "tool" && !!item.result))
  expect(s.items().at(-1)).toMatchObject({ type: "tool", label: "Failed npm", result: { isError: true } })
  expect(s.items().at(-1)).not.toHaveProperty("result.stopped")
})

test("a stop marks the turn's result as stopped", async () => {
  const s = setup()
  const running = await started(s)
  await s.session.interrupt()
  expect(running.interrupts).toBe(1)
  expect(s.events.some((event) => event.kind === "stopping")).toBe(true)

  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  expect(s.results()).toEqual([{ type: "result", id: "r1", durationMs: 5, isError: false, stopped: true }])
})

test("Force stop works only after a stop was asked, and ends the turn as stopped", async () => {
  const s = setup()
  await started(s)
  expect(s.session.forceStop()).toBe(false)
  expect(s.session.busy).toBe(true)

  await s.session.interrupt()
  expect(s.session.forceStop()).toBe(true)
  expect(s.results()).toEqual([expect.objectContaining({ stopped: true })])
  expect(s.statuses()).toEqual([true, false])
  expect(s.session.forceStop()).toBe(false)
})

test("a permission request shows an item, and the first answer settles it", async () => {
  const s = setup()
  const running = await started(s)
  const ask = running.options.canUseTool as CanUseTool
  const reply = ask("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "call1" } as never)
  expect(s.items().at(-1)).toMatchObject({ type: "permission", requestId: "call1", detail: "ls" })

  s.session.answerPermission("call1", "allow")
  s.session.answerPermission("call1", "decline")
  expect(await reply).toEqual({ behavior: "allow", updatedInput: { command: "ls" } })
  expect(s.items().filter((item) => item.type === "permission" && item.answered)).toHaveLength(1)
})

test("a stream that ends mid-turn fails the turn, and the next message starts Claude Code again", async () => {
  const s = setup()
  const running = await started(s)
  running.end()
  await until(() => s.statuses().length === 2)
  expect(s.items().at(-1)).toMatchObject({ type: "error", message: "Claude Code exited before it finished the turn." })
  expect(s.session.busy).toBe(false)

  s.session.send("Again")
  await until(() => s.queries.length === 2)
})

async function inbox(running: FakeQuery, count: number) {
  const read: unknown[] = []
  const messages = running.prompt![Symbol.asyncIterator]()
  while (read.length < count) {
    const { value, done } = await messages.next()
    if (done) break
    read.push({ uuid: value.uuid, content: value.message.content, ...(value.priority ? { priority: value.priority } : {}) })
  }
  return read
}

for (const end of ["end", "fail"] as const) {
  test(`a steer Claude Code exits without reading (${end}) goes to the queue before the turn ends, and not to the next query`, async () => {
    const unsent: { text: string; busy: boolean }[] = []
    const s: ReturnType<typeof setup> = setup(undefined, (messages) => void unsent.push(...messages.map(({ text }) => ({ text, busy: s.session.busy }))))
    const running = await started(s)
    s.session.steer("Also check the tests")
    const steer = s.items().at(-1)!
    if (end === "end") running.end()
    else running.fail(new Error("Claude Code exited"))
    await until(() => !s.session.busy)
    expect(unsent).toEqual([{ text: "Also check the tests", busy: true }])
    expect(s.events).toContainEqual({ kind: "items.remove", ids: [steer.id] })

    s.session.send("Again")
    await until(() => s.queries.length === 2)
    const next = s.items().findLast((item) => item.type === "user" && item.text === "Again")!
    expect(await inbox(s.queries[1]!, 1)).toEqual([{ uuid: next.id, content: "Again" }])
    s.queries[1]!.push(result("r2"))
    await until(() => !s.session.busy)
  })
}

const REQUEST_LIMIT_MS = 20
const requesting = { type: "system", subtype: "status", status: "requesting", uuid: "rq", session_id: "s1" }

test("a request Claude Code hears nothing back for fails the turn and ends Claude Code, and the next message starts it again", async () => {
  const s = setup(undefined, undefined, { requestLimitMs: REQUEST_LIMIT_MS })
  const running = await started(s)
  running.push(requesting)
  await until(() => !s.session.busy)
  expect(s.items().at(-1)).toMatchObject({ type: "error", message: "Claude sent nothing for 10 minutes. The API or a gateway in front of it is not responding." })
  expect(running.closed).toBe(true)

  s.session.send("Again")
  await until(() => s.queries.length === 2)
})

test("any frame after a request clears its wait, and a turn's end does too", async () => {
  const s = setup(undefined, undefined, { requestLimitMs: REQUEST_LIMIT_MS })
  const running = await started(s)
  running.push(requesting)
  running.push({ type: "stream_event", uuid: "a1", session_id: "s1", parent_tool_use_id: null, event: { type: "message_start", message: {} } })
  running.push(requesting)
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  await Bun.sleep(REQUEST_LIMIT_MS * 4)
  expect(s.items().some((item) => item.type === "error")).toBe(false)
  expect(running.closed).toBe(false)
})

test("a stream that ends between turns shows nothing, and the next message starts Claude Code again", async () => {
  const s = setup()
  const running = await started(s)
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  running.end()
  await Bun.sleep(10)
  expect(s.items().some((item) => item.type === "error")).toBe(false)

  s.session.send("Again")
  await until(() => s.queries.length === 2)
})

test("a session closed while it looks for Claude Code starts none", async () => {
  const s = setup()
  s.session.send("Hello")
  s.session.close()
  await Bun.sleep(5)
  expect(s.queries).toHaveLength(0)
})

test("closing the session ends its stream without an error", async () => {
  const s = setup()
  await started(s)
  s.session.close()
  await Bun.sleep(10)
  expect(s.items().some((item) => item.type === "error")).toBe(false)
})

test("a failure shows an error and ends the turn, and the next message starts again", async () => {
  const s = setup()
  const running = await started(s)
  running.fail(new Error("Claude Code exited"))
  await until(() => s.statuses().length === 2)
  expect(s.items().at(-1)).toMatchObject({ type: "error", message: "Claude Code exited" })
  expect(s.statuses()).toEqual([true, false])

  s.session.send("Again")
  await until(() => s.queries.length === 2)
  expect(s.statuses()).toEqual([true, false, true])
})

test("a new session that fails before Claude Code starts it keeps no id, so the next message starts a new one", async () => {
  const s = setup()
  const running = await started(s)
  running.push(result("r1", { subtype: "error_during_execution", is_error: true, session_id: "unwritten", errors: ["API Error: 500"] }))
  running.fail(new Error("Claude Code process exited with code 1"))
  await until(() => !s.session.busy)
  expect(s.sessionIds).toEqual([])

  s.session.send("Again")
  await until(() => s.queries.length === 2)
  expect(s.queries[1]!.options.resume).toBeUndefined()
  s.queries[1]!.push({ type: "system", subtype: "init", uuid: "i1", session_id: "s2", model: "claude-opus-5-5" })
  await until(() => s.sessionIds.length === 1)
  expect(s.sessionIds).toEqual(["s2"])
})

const toolUse = (id: string, command: string) => ({ type: "assistant", uuid: `a-${id}`, session_id: "s1", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } })
const tools = (s: ReturnType<typeof setup>) => s.items().filter((item): item is Extract<ThreadItem, { type: "tool" }> => item.type === "tool")

test("a turn that a dead stream or a failure ends shows its open tool calls as unfinished", async () => {
  const s = setup()
  const first = await started(s)
  first.push(toolUse("call1", "npm test"))
  await until(() => tools(s).length === 1)
  first.end()
  await until(() => s.statuses().length === 2)
  expect(tools(s).at(-1)).toMatchObject({ id: "call1", label: "Failed npm", result: { output: "The tool call did not finish.", isError: true } })
  expect(s.items().at(-1)).toMatchObject({ type: "error", message: "Claude Code exited before it finished the turn." })

  s.session.send("Again")
  await until(() => s.queries.length === 2)
  const second = s.queries[1]!
  second.push(toolUse("call2", "npm run build"))
  await until(() => tools(s).length === 3)
  second.fail(new Error("Claude Code process exited with code 1"))
  await until(() => s.statuses().length === 4)
  expect(tools(s).at(-1)).toMatchObject({ id: "call2", label: "Failed npm", result: { isError: true } })
  expect(tools(s).filter((tool) => tool.id === "call1")).toHaveLength(2)
})

test("a turn the user stopped shows its open tool calls as stopped when Claude Code dies", async () => {
  const s = setup()
  const running = await started(s)
  running.push(toolUse("call1", "sleep 20"))
  await until(() => tools(s).length === 1)
  await s.session.interrupt()
  running.fail(new Error("Claude Code process exited with code 1"))
  await until(() => s.statuses().length === 2)
  expect(tools(s).at(-1)).toMatchObject({ id: "call1", label: "Stopped sleep", result: { isError: true, stopped: true } })
})

test("a conversation Claude Code cannot find to resume is dropped, and the next message starts a new one", async () => {
  const s = setup("gone")
  const running = await started(s)
  expect(running.options.resume).toBe("gone")
  running.push(result("r1", { subtype: "error_during_execution", is_error: true, session_id: "gone", errors: ["No conversation found with session ID: gone"] }))
  running.fail(new Error("Claude Code process exited with code 1"))
  await until(() => s.queries.length === 1 && !s.session.busy && s.items().some((item) => item.type === "error"))
  await Bun.sleep(10)
  const errors = s.items().filter((item) => item.type === "error")
  expect(errors).toEqual([expect.objectContaining({ message: "Claude Code could not find the earlier conversation. Your next message starts a new conversation in this tab." })])
  expect(s.sessionIds).toEqual([undefined])

  s.session.send("Again")
  await until(() => s.queries.length === 2)
  expect(s.queries[1]!.options.resume).toBeUndefined()
  s.queries[1]!.push({ type: "system", subtype: "init", uuid: "i1", session_id: "fresh", model: "claude-opus-5-5" })
  await until(() => s.sessionIds.length === 2)
  expect(s.sessionIds).toEqual([undefined, "fresh"])
})

test("a conversation Claude Code names as missing only in its exit error is dropped too", async () => {
  const s = setup("gone")
  const running = await started(s)
  running.fail(new Error("Claude Code process exited with code 1: No conversation found with session ID: gone"))
  await until(() => !s.session.busy)
  expect(s.items().at(-1)).toMatchObject({ type: "error", message: expect.stringContaining("could not find the earlier conversation") })
  expect(s.sessionIds).toEqual([undefined])
  s.session.send("Again")
  await until(() => s.queries.length === 2)
  expect(s.queries[1]!.options.resume).toBeUndefined()
})

test("a Force stop hands a steer Claude Code has not read to the queue, and none stays waiting", async () => {
  const unsent: unknown[] = []
  const s = setup(undefined, (messages) => void unsent.push(...messages))
  await started(s)
  s.session.steer("Also check the tests")
  const steer = s.items().at(-1)!
  await s.session.interrupt()
  expect(s.session.forceStop()).toBe(true)
  expect(s.events).toContainEqual({ kind: "items.remove", ids: [steer.id] })
  expect(unsent).toStrictEqual([{ id: steer.id, text: "Also check the tests" }])
  const shown = new Map(s.items().map((item) => [item.id, item]))
  for (const { ids } of s.events.flatMap((event) => (event.kind === "items.remove" ? [event] : []))) for (const id of ids) shown.delete(id)
  expect([...shown.values()].some((item) => item.type === "user" && item.waiting)).toBe(false)
})

for (const echoed of [true, false]) {
  test(`a steer that missed its turn ${echoed ? "is not queued after the next turn took it" : "goes to the queue when Claude Code exits before the next turn takes it"}`, async () => {
    const unsent: unknown[] = []
    const s = setup(undefined, (messages) => void unsent.push(...messages))
    const running = await started(s)
    s.session.steer("Now reply with just: second")
    const steer = s.items().at(-1)!
    running.push(result("r1", { stop_reason: "end_turn", user_message_uuids: [s.items()[0]!.id] }))
    await until(() => s.results().length === 1)
    if (echoed) running.push({ type: "system", subtype: "init", uuid: "i2", session_id: "s1", model: "claude-haiku-5-5", user_message_uuids: [steer.id] })
    running.end()
    await until(() => !s.session.busy)
    expect(unsent).toEqual(echoed ? [] : [{ id: steer.id, text: "Now reply with just: second" }])
  })
}

test("closing hands back, once, each steer Claude Code has not read, and none that it has", async () => {
  const unsent: unknown[] = []
  const s = setup(undefined, (messages) => void unsent.push(...messages))
  const running = await started(s)
  s.session.steer("Read")
  const read = s.items().at(-1)!
  s.session.steer("Unread", [{ mediaType: "image/png", data: "abc" }])
  const unread = s.items().at(-1)!
  running.push({ type: "system", subtype: "init", uuid: "i2", session_id: "s1", model: "claude-haiku-5-5", user_message_uuids: [read.id] })
  await until(() => s.items().at(-1)!.id === read.id || s.items().some((item) => item.id === read.id && item.type === "user" && !item.waiting))
  s.session.close()
  s.session.close()
  expect(unsent).toEqual([{ id: unread.id, text: "Unread", images: [{ mediaType: "image/png", data: "abc" }] }])
  expect(s.events).toContainEqual({ kind: "items.remove", ids: [unread.id] })
})

test("closing hands back a steer that missed its turn, until the next turn names it", async () => {
  const unsent: unknown[] = []
  const s = setup(undefined, (messages) => void unsent.push(...messages))
  const running = await started(s)
  s.session.steer("Second")
  const steer = s.items().at(-1)!
  running.push(result("r1", { user_message_uuids: [s.items()[0]!.id] }))
  await until(() => s.results().length === 1)
  s.session.close()
  expect(unsent).toEqual([{ id: steer.id, text: "Second" }])
})

test("closing hands back no steer of a turn that ended, from a Claude Code that does not say what it read", async () => {
  const unsent: unknown[] = []
  const s = setup(undefined, (messages) => void unsent.push(...messages))
  const running = await started(s)
  s.session.steer("Instead")
  running.push(result("r1", { terminal_reason: "aborted_streaming" }))
  running.push(result("r2"))
  await until(() => !s.session.busy)
  s.session.close()
  expect(unsent).toEqual([])
})

const IDLE_MS = 20

async function idleAfterTurn() {
  const s = setup(undefined, undefined, { idleMs: IDLE_MS })
  const running = await started(s)
  running.push({ type: "system", subtype: "init", uuid: "i1", session_id: "s1", model: "claude-opus-5-5" })
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  return { s, running }
}

const pastIdle = () => Bun.sleep(IDLE_MS * 4)

test("an idle session closes Claude Code's process, and shows nothing for it", async () => {
  const { s, running } = await idleAfterTurn()
  const shown = s.events.length
  await until(() => running.closed)
  await pastIdle()
  expect(s.events).toHaveLength(shown)
  expect(s.session.busy).toBe(false)
})

test("a busy session keeps its process", async () => {
  const s = setup(undefined, undefined, { idleMs: IDLE_MS })
  const running = await started(s)
  running.push({ type: "system", subtype: "init", uuid: "i1", session_id: "s1", model: "claude-opus-5-5" })
  await until(() => s.events.some((event) => event.kind === "init"))
  await pastIdle()
  expect(running.closed).toBe(false)
})

test("a session keeps its process while background work runs, and waits idle again once it ends", async () => {
  const { s, running } = await idleAfterTurn()
  running.push({ type: "system", subtype: "background_tasks_changed", uuid: "bt1", session_id: "s1", tasks: [{ task_id: "b1", task_type: "local_bash", description: "npm run dev" }] })
  running.push({ type: "system", subtype: "task_started", uuid: "ts1", session_id: "s1", task_id: "t1", tool_use_id: "call1", task_type: "local_agent", description: "Find tests", is_backgrounded: true })
  await until(() => lastSubagent(s) !== undefined)
  await pastIdle()
  expect(running.closed).toBe(false)

  running.push({ type: "system", subtype: "background_tasks_changed", uuid: "bt2", session_id: "s1", tasks: [] })
  await pastIdle()
  expect(running.closed).toBe(false)

  running.push({ type: "system", subtype: "task_notification", uuid: "tn1", session_id: "s1", task_id: "t1", status: "completed", output_file: "", summary: "Found them" })
  await until(() => running.closed)
})

async function stopHook(running: FakeQuery, crons: SessionCronSummary[]) {
  const input = { hook_event_name: "Stop", session_id: "s1", transcript_path: "/tmp/s1.jsonl", cwd: DIR, stop_hook_active: false, session_crons: crons } as const
  for (const matcher of running.options.hooks?.Stop ?? []) for (const hook of matcher.hooks) await hook(input, undefined, { signal: new AbortController().signal })
}

async function beforeTool(running: FakeQuery, tool: string, callId: string, agentId?: string) {
  const input = { hook_event_name: "PreToolUse", session_id: "s1", transcript_path: "/tmp/s1.jsonl", cwd: DIR, tool_name: tool, tool_input: {}, tool_use_id: callId, ...(agentId ? { agent_id: agentId } : {}) } as const
  for (const { matcher, hooks } of running.options.hooks?.PreToolUse ?? []) if (new RegExp(matcher!).test(tool)) for (const hook of hooks) await hook(input, callId, { signal: new AbortController().signal })
}
const COMET = { name: "comet", url: "http://127.0.0.1:0/mcp", authorization: "Bearer t", timeoutMs: 1000, autoApprovedTools: [], instructions: "" }
const callOf = (id: string) => ({ "claudecode/toolUseId": id, progressToken: 1 })

test("says which subagent made a call of the delegate tools, also when two call at once", async () => {
  const s = setup(undefined, undefined, { tools: COMET }), running = await started(s)
  await Promise.all([beforeTool(running, "mcp__comet__delegate", "c1", "t1"), beforeTool(running, "mcp__comet__task_send", "c2", "t2"), beforeTool(running, "mcp__comet__delegate", "c3")])
  expect(["c2", "c1", "c3"].map((id) => s.session.callerOf(callOf(id)))).toEqual(["t2", "t1", undefined])
  expect(s.session.callerOf(callOf("c1"))).toBeUndefined()
  expect(s.session.callerOf({})).toBeUndefined()
})

test("traces no call of another tool, and forgets the calls once Claude Code is gone", async () => {
  const s = setup(undefined, undefined, { tools: COMET }), running = await started(s)
  for (const tool of ["mcp__comet__show", "mcp__other__delegate", "Bash"]) await beforeTool(running, tool, "c1", "t1")
  expect(s.session.callerOf(callOf("c1"))).toBeUndefined()
  await beforeTool(running, "mcp__comet__delegate", "c2", "t1")
  s.session.close()
  expect(s.session.callerOf(callOf("c2"))).toBeUndefined()
  expect((await started(setup())).options.hooks).not.toHaveProperty("PreToolUse")
})

test("a session keeps its process while Claude Code has jobs scheduled, and waits idle again once none is left", async () => {
  const s = setup(undefined, undefined, { idleMs: IDLE_MS })
  const running = await started(s)
  await stopHook(running, [{ id: "c1", schedule: "*/5 * * * *", recurring: true, prompt: "Check the deploy" }])
  running.push(result("r1"))
  await until(() => !s.session.busy)
  await pastIdle()
  expect(running.closed).toBe(false)

  await stopHook(running, [])
  running.push(result("r2"))
  await until(() => running.closed)
})

test("a request that waits keeps the process, and the wait starts again once it is answered", async () => {
  const { s, running } = await idleAfterTurn()
  const ask = running.options.canUseTool as CanUseTool
  void ask("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "call1" } as never)
  await pastIdle()
  expect(running.closed).toBe(false)

  s.session.answerPermission("call1", "allow")
  await until(() => running.closed)
})

test("the next message after an idle close resumes the same session, with the settings and approvals it had", async () => {
  const { s, running } = await idleAfterTurn()
  const ask = running.options.canUseTool as CanUseTool
  const suggestions = [
    { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }], behavior: "allow", destination: "localSettings" },
    { type: "addDirectories", directories: ["/work/shared"], destination: "localSettings" },
    { type: "setMode", mode: "acceptEdits", destination: "session" },
  ]
  void ask("Bash", { command: "npm test" }, { signal: new AbortController().signal, toolUseID: "call1", suggestions } as never)
  s.session.answerPermission("call1", "allow-session")
  void ask("Edit", { file_path: "/work/app/a.ts" }, { signal: new AbortController().signal, toolUseID: "call2" } as never)
  s.session.answerPermission("call2", "allow-session")
  await until(() => running.closed)

  await s.session.configure({ ...SETTINGS, model: "opus", effort: "high", permissionMode: "acceptEdits" })
  s.session.send("Again")
  await until(() => s.queries.length === 2)
  expect(s.queries[1]!.options).toMatchObject({ resume: "s1", model: "opus", effort: "high", permissionMode: "acceptEdits", allowedTools: ["Bash(npm test:*)", "Edit"], additionalDirectories: ["/work/shared"] })
  expect(s.sessionIds).toEqual(["s1"])
})

test("a session that leaves no transcript keeps its process, since nothing could resume it", async () => {
  const s = setup(undefined, undefined, { idleMs: IDLE_MS, ephemeral: true })
  const running = await started(s)
  expect(running.options.env?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false")
  expect(running.options.persistSession).toBe(false)
  expect(running.options.env).not.toHaveProperty("CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS")
  running.push(result("r1"))
  await until(() => !s.session.busy)
  await pastIdle()
  expect(running.closed).toBe(false)
})

test("a saved session can have Claude Code report its state", async () => {
  const running = await started(setup(undefined, undefined, { reportsIdle: true }))
  expect(running.options.env?.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS).toBe("1")
  expect(running.options).not.toHaveProperty("persistSession")
})

test("an idle close that fails Claude Code's stream shows nothing", async () => {
  const s = setup(undefined, undefined, { idleMs: IDLE_MS })
  const running = await started(s)
  running.failsOnClose = true
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  await until(() => running.closed)
  s.session.send("Again")
  await until(() => s.queries.length === 2)
  expect(s.items().some((item) => item.type === "error")).toBe(false)
  expect(s.statuses()).toEqual([true, false, true])
})

test("each message reaches Claude Code in order, with its images before its text", async () => {
  const s = setup()
  const running = await started(s)
  const read = inbox(running, 3)
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  const image = { mediaType: "image/png" as const, data: "abc" }
  s.session.send("Look at this", [image])
  s.session.send("", [image])
  const ids = s.items().flatMap((item) => (item.type === "user" ? [item.id] : []))
  const block = { type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } }
  expect(await read).toEqual([
    { uuid: ids[0], content: "Hello" },
    { uuid: ids[1], content: [block, { type: "text", text: "Look at this" }] },
    { uuid: ids[2], content: [block] },
  ])
})

test("closing the session ends the messages Claude Code reads", async () => {
  const s = setup()
  const running = await started(s)
  const messages = running.prompt![Symbol.asyncIterator]()
  await messages.next()
  const waiting = messages.next()
  s.session.close()
  expect(await waiting).toEqual({ value: undefined, done: true })
  expect(await messages.next()).toEqual({ value: undefined, done: true })
})

test("closing a session that never started shows and hands back nothing", () => {
  const unsent: unknown[] = []
  const s = setup(undefined, (messages) => void unsent.push(messages))
  s.session.close()
  expect(s.events).toEqual([])
  expect(unsent).toEqual([])
})

test("a steer while no turn runs sends the message as a new turn", async () => {
  const s = setup()
  s.session.steer("Hello")
  await until(() => s.queries.length === 1)
  expect(s.items()).toEqual([{ type: "user", id: expect.any(String), text: "Hello", at: expect.any(Number) }])
  expect(s.statuses()).toEqual([true])
})

test("a frame that names a steer as its one user message shows it taken", async () => {
  const s = setup()
  const running = await started(s)
  s.session.steer("Also check the tests")
  const steer = s.items().at(-1)!
  running.push({ type: "user", uuid: "u2", session_id: "s1", parent_tool_use_id: null, user_message_uuid: steer.id, message: { role: "user", content: [] } })
  await until(() => s.items().filter((item) => item.id === steer.id).length === 2)
  expect(s.items().at(-1)).toEqual({ type: "user", id: steer.id, text: "Also check the tests", at: expect.any(Number), steered: true })
})

test("during a stop, a reply still streams, a compaction that fails shows as stopped, and a call that succeeds stays a success", async () => {
  const s = setup()
  const running = await started(s)
  running.push(toolUse("call1", "ls"))
  await until(() => tools(s).length === 1)
  await s.session.interrupt()
  const stream = (event: object) => ({ type: "stream_event", uuid: "a2", session_id: "s1", parent_tool_use_id: null, event })
  running.push(stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }))
  running.push(stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Stopping" } }))
  running.push({ type: "system", subtype: "status", status: "compacting", uuid: "c1", session_id: "s1" })
  running.push({ type: "system", subtype: "status", status: null, compact_result: "failed", uuid: "c2", session_id: "s1" })
  running.push({ type: "user", uuid: "u2", session_id: "s1", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call1", content: "a.ts" }] } })
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  expect(s.events).toContainEqual(expect.objectContaining({ kind: "text.delta" }))
  expect(s.items().flatMap((item) => (item.type === "compaction" ? [item.status] : []))).toEqual(["running", "stopped"])
  expect(tools(s).at(-1)).toMatchObject({ id: "call1", result: { isError: false } })
  expect(tools(s).at(-1)).not.toHaveProperty("result.stopped")
})

test("an AskUserQuestion call asks its questions, and only answers settle it", async () => {
  const s = setup()
  const running = await started(s)
  const ask = running.options.canUseTool as CanUseTool
  const input = { questions: [{ question: "Which file?", header: "File", options: [{ label: "a.ts" }, { label: "b.ts" }] }] }
  const reply = ask("AskUserQuestion", input, { signal: new AbortController().signal, toolUseID: "call1" } as never)
  expect(s.items().at(-1)).toMatchObject({ type: "question", requestId: "call1" })

  s.session.answerPermission("call1", "allow")
  s.session.answerQuestion("call1", { "Which file?": "a.ts" })
  expect(await reply).toEqual({ behavior: "allow", updatedInput: { ...input, answers: { "Which file?": "a.ts" } } })
})

test("a request still open is denied when the session closes or fails, or when Claude Code cancels it", async () => {
  const messages = { close: "The session was closed.", fail: "The session failed.", abort: "The request was cancelled." }
  for (const end of ["close", "fail", "abort"] as const) {
    const s = setup()
    const running = await started(s)
    const ask = running.options.canUseTool as CanUseTool
    const controller = new AbortController()
    const reply = ask("Bash", { command: "ls" }, { signal: controller.signal, toolUseID: "call1" } as never)
    if (end === "close") s.session.close()
    else if (end === "fail") running.fail(new Error("Claude Code exited"))
    else controller.abort()
    expect(await reply).toEqual({ behavior: "deny", message: messages[end] })
    expect(s.items().some((item) => item.type === "permission" && item.answered)).toBe(true)
  }
})

test("reports how full the context is after a compaction, each response of the thread's own and each turn, and not for other frames", async () => {
  const s = setup()
  const running = await started(s)
  running.push({ type: "system", subtype: "compact_boundary", uuid: "cb1", session_id: "s1", compact_metadata: { trigger: "auto", pre_tokens: 150_000 } })
  await until(() => s.contexts().length === 1)

  const responded = (parent: string | null) => ({ type: "stream_event", uuid: "e1", session_id: "s1", parent_tool_use_id: parent, event: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } } })
  running.push(responded("call1"))
  running.push(responded(null))
  await until(() => s.contexts().length === 2)

  running.push({ type: "system", subtype: "init", uuid: "i1", session_id: "s1", model: "claude-opus-5-5" })
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  running.push({ type: "system", subtype: "informational", level: "warning", content: "A hook says hello.", uuid: "n1", session_id: "s1" })
  await until(() => s.items().some((item) => item.type === "notice"))
  expect(s.contexts()).toHaveLength(3)
  expect(new Set(s.contexts().map((event) => JSON.stringify(event)))).toEqual(new Set([JSON.stringify({ kind: "context", reading: { percent: 10, tokens: 20_000, maxTokens: 200_000 } })]))
})

test("a notice between turns leaves the tab idle", async () => {
  const s = setup()
  const running = await started(s)
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  running.push({ type: "system", subtype: "informational", level: "warning", content: "A hook says hello.", uuid: "n1", session_id: "s1" })
  await until(() => s.items().some((item) => item.type === "notice"))
  expect(s.session.busy).toBe(false)
  expect(s.statuses()).toEqual([true, false])
})

test("a new title waits for /rename's result, and another turn's result does not apply it", async () => {
  const s = setup()
  const running = await started(s)
  running.push({ type: "system", subtype: "session_title_changed", title: "Probe title", uuid: "t1", session_id: "s1" })
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  expect(s.renames).toEqual([])
  s.session.send("/rename Probe title")
  running.push(result("r2", { local_command: "rename", num_turns: 0 }))
  await until(() => s.statuses().length === 4)
  expect(s.renames).toEqual(["Probe title"])
})

async function runWithSubagent(schema?: Record<string, unknown>) {
  let running!: FakeQuery
  const query = ({ options }: { options?: Options }) => (running = new FakeQuery(options ?? {})) as unknown as Query
  const open = (dir: string, emit: (event: ThreadEvent) => void, options: DriverSessionConfig) => new ClaudeSession(dir, emit, { ...options, onRateLimit: () => {}, compactIdle: () => false }, query as never)
  const run = startRun({ open }, DIR, { settings: SETTINGS, ...(schema ? { outputSchema: schema } : {}) }, "Explore it.", { request: () => {} })
  let ended: string | undefined
  void run.done.then((outcome) => (ended = outcome.status === "completed" ? outcome.answer : outcome.status))
  await until(() => running !== undefined)
  const push = (...messages: object[]) => messages.forEach((message) => running.push({ session_id: "s1", ...message }))
  push({ type: "system", subtype: "task_started", task_id: "t1", task_type: "local_agent", description: "Explore", uuid: "ts" })
  return { run, running, push, ended: () => ended }
}

const said = (uuid: string, text: string) => ({ type: "assistant", uuid, parent_tool_use_id: null, message: { content: [{ type: "text", text }] } })
const toolResult = { type: "user", uuid: "tr", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call", content: "ok" }] } }
const reported = { type: "system", subtype: "task_notification", task_id: "t1", status: "completed", summary: "Found it", uuid: "tn" }
const idle = { type: "system", subtype: "session_state_changed", state: "idle", uuid: "st" }
const woken = { type: "system", subtype: "init", uuid: "i2", model: "claude-haiku-5-5" }

test("a run whose subagent reports while the last text is written waits for the turn that uses the report", async () => {
  const s = await runWithSubagent()
  expect(s.running.options.env).toMatchObject({ CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1", PATH: process.env.PATH })
  expect(s.running.options.persistSession).toBe(false)
  s.push(toolResult, reported, said("a1", "The subagent still runs."), result("r1"))
  await Bun.sleep(30)
  expect(s.ended()).toBeUndefined()
  s.push(woken, said("a2", "It found three callers."), result("r2", { origin: { kind: "task-notification" } }))
  await Bun.sleep(30)
  expect(s.ended()).toBeUndefined()
  s.push(idle)
  await until(() => s.ended() !== undefined)
  expect(s.ended()).toBe("It found three callers.")
  expect(s.running.closed).toBe(true)
})

test("a run whose subagent reported before a tool's result ends with its turn, since that turn read the report", async () => {
  const s = await runWithSubagent()
  s.push(reported, toolResult, said("a1", "Three callers."), result("r1"))
  await until(() => s.ended() !== undefined)
  expect(s.ended()).toBe("Three callers.")
})

test("a run with a schema does not take its last tool result, which is its output's, as a sign that the report was read", async () => {
  const s = await runWithSubagent({ type: "object" })
  s.push(reported, toolResult, said("a1", "Draft."), result("r1"))
  await Bun.sleep(30)
  expect(s.ended()).toBeUndefined()
  s.push(idle)
  await until(() => s.ended() === "Draft.")
})

test("a run ends with its turn when only a subagent's own subagent reports after the last tool result", async () => {
  const s = await runWithSubagent()
  const nested = { task_id: "t2", owned_by_subagent: true }
  s.push({ type: "system", subtype: "task_started", task_type: "local_agent", description: "Look deeper", uuid: "ts2", ...nested })
  s.push(reported, toolResult, { ...reported, uuid: "tn2", ...nested }, said("a1", "Three callers."), result("r1"))
  await until(() => s.ended() !== undefined)
  expect(s.ended()).toBe("Three callers.")
})

test("a run whose subagent's report starts no turn ends once Claude Code rests, or once the wait is over", async () => {
  const rested = await runWithSubagent()
  rested.push(reported, said("a1", "Done."), result("r1"), idle)
  await until(() => rested.ended() === "Done.")

  const silent = await runWithSubagent()
  jest.useFakeTimers()
  try {
    silent.push(reported, said("a1", "Done."), result("r1"))
    for (let i = 0; i < 50; i++) await Promise.resolve()
    jest.advanceTimersByTime(WAKE_LIMIT_MS - 1)
    for (let i = 0; i < 50; i++) await Promise.resolve()
    expect(silent.ended()).toBeUndefined()
    jest.advanceTimersByTime(1)
    for (let i = 0; i < 50; i++) await Promise.resolve()
    expect(silent.ended()).toBe("Done.")
  } finally {
    jest.useRealTimers()
  }
})

test("a run that waits for a turn ends at once when it is stopped, and fails when Claude Code exits", async () => {
  const stopped = await runWithSubagent()
  stopped.push(reported, said("a1", "Done."), result("r1"))
  await Bun.sleep(30)
  stopped.run.stop()
  await until(() => stopped.ended() === "stopped")

  const exited = await runWithSubagent()
  exited.push(reported, said("a1", "Done."), result("r1"))
  await Bun.sleep(30)
  expect(exited.ended()).toBeUndefined()
  exited.running.end()
  expect(await exited.run.done).toEqual({ status: "failed", error: "Claude Code exited. Its process exited before it replied to the work it waited on.", lastAnswer: "Done." })
})

test("a run ends with its turn whatever a background command reports", async () => {
  const s = await runWithSubagent()
  s.push({ type: "system", subtype: "task_started", task_id: "b1", task_type: "local_bash", description: "sleep", uuid: "ts2" }, reported, toolResult, { ...reported, task_id: "b1" }, said("a1", "Done."), result("r1"))
  await until(() => s.ended() === "Done.")
})

test("forceStop settles open requests, running subagents, compaction, and streaming text", async () => {
  const s = setup()
  const running = await started(s)
  const ask = running.options.canUseTool as CanUseTool
  const pendingAsk = ask("Bash", { command: "sleep 10" }, { signal: new AbortController().signal, toolUseID: "perm-1" } as never)
  running.push({ type: "system", subtype: "status", status: "compacting", uuid: "cmp-1", session_id: "s1" })
  running.push({ type: "system", subtype: "task_started", task_id: "sub-1", task_type: "local_agent", description: "Explore", uuid: "ts-1", session_id: "s1" })
  running.push({ type: "stream_event", uuid: "txt-1", session_id: "s1", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } })
  running.push({ type: "stream_event", uuid: "txt-1", session_id: "s1", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Halfway" } } })
  await until(() => s.events.some((e) => e.kind === "text.delta") && s.events.some((e) => e.kind === "subagent.meta"))

  await s.session.interrupt()
  expect(s.session.forceStop()).toBe(true)
  expect(await pendingAsk).toMatchObject({ behavior: "deny" })
  expect(s.items().findLast((item) => item.id === "compaction:cmp-1")).toEqual({ type: "compaction", id: "compaction:cmp-1", status: "stopped" })
  expect(s.items().findLast((item) => item.id === "txt-1")).toMatchObject({ type: "text", id: "txt-1", text: "Halfway", done: true, interrupted: true, interruptedReason: "stopped" })
  expect(s.events.findLast((e) => e.kind === "subagent.meta" && e.subagent.id === "sub-1")).toMatchObject({ subagent: { id: "sub-1", status: "stopped" } })
  expect(s.results().at(-1)).toMatchObject({ stopped: true })
  expect(s.session.busy).toBe(false)
})

test("interrupt during startup before query creation cancels launch and finishes turn cleanly", async () => {
  let resolveFile!: (value: string | undefined) => void
  const filePromise = new Promise<string | undefined>((resolve) => (resolveFile = resolve))
  const s = setup(undefined, undefined, { codeFile: () => filePromise })
  s.session.send("Hello")
  expect(s.session.busy).toBe(true)
  expect(s.queries).toHaveLength(0)

  await s.session.interrupt()
  resolveFile("/versions/1")
  await until(() => !s.session.busy)
  expect(s.queries).toHaveLength(0)
  expect(s.results().at(-1)).toMatchObject({ stopped: true })
  expect(s.statuses()).toEqual([true, false])
})

test("result frame settles any open compaction or streaming reply left open when turn finishes", async () => {
  const s = setup()
  const running = await started(s)
  running.push({ type: "system", subtype: "status", status: "compacting", uuid: "cmp-2", session_id: "s1" })
  running.push({ type: "stream_event", uuid: "txt-2", session_id: "s1", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } })
  running.push({ type: "stream_event", uuid: "txt-2", session_id: "s1", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Interrupted line" } } })
  await until(() => s.events.some((e) => e.kind === "text.delta"))
  running.push(result("r-end", { terminal_reason: "aborted_streaming" }))
  await until(() => !s.session.busy)
  expect(s.items().findLast((item) => item.id === "compaction:cmp-2")).toEqual({ type: "compaction", id: "compaction:cmp-2", status: "failed" })
  expect(s.items().findLast((item) => item.id === "txt-2")).toMatchObject({ type: "text", id: "txt-2", text: "Interrupted line", done: true, interrupted: true, interruptedReason: "failed" })
})

test("a run whose background subagent finishes after result (while idle) still waits for Claude's owed wake turn", async () => {
  const s = await runWithSubagent()
  s.push(said("a1", "Subagent still running."), result("r1"))
  await until(() => !s.run.session.busy)
  s.push(reported)
  await Bun.sleep(20)
  expect(s.ended()).toBeUndefined()
  s.push(woken, said("a2", "Followed up after wake."), result("r2", { origin: { kind: "task-notification" } }), idle)
  await until(() => s.ended() !== undefined)
  expect(s.ended()).toBe("Followed up after wake.")

  const noWake = await runWithSubagent()
  noWake.push(said("a1", "Already done."), result("r1"))
  await until(() => !noWake.run.session.busy)
  noWake.push(reported)
  await Bun.sleep(20)
  expect(noWake.ended()).toBeUndefined()
  noWake.push(idle)
  await until(() => noWake.ended() !== undefined)
  expect(noWake.ended()).toBe("Already done.")
})

const commandList = (...ids: string[]) => ({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((id) => ({ task_id: id, task_type: "local_bash", description: `run ${id}` })), uuid: "bg" })

async function runWithCommand() {
  let running!: FakeQuery
  const query = ({ options }: { options?: Options }) => (running = new FakeQuery(options ?? {})) as unknown as Query
  const open = (dir: string, emit: (event: ThreadEvent) => void, options: DriverSessionConfig) => new ClaudeSession(dir, emit, { ...options, onRateLimit: () => {}, compactIdle: () => false }, query as never)
  const ended: string[] = [], runs: SessionRuns = new SessionRuns({ open }, DIR, { settings: SETTINGS, onSessionId: () => {}, reportsIdle: true }, { request: () => {}, ended: (outcome) => ended.push(outcome.status === "completed" ? outcome.answer : `${outcome.status}, running: ${runs.background.length}${"error" in outcome ? `, ${outcome.error}` : ""}`) })
  runs.send({ text: "Run the tests." })
  await until(() => running !== undefined)
  const push = (...messages: object[]) => messages.forEach((message) => running.push({ session_id: "s1", ...message }))
  push(commandList("b1"), { type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "call", task_type: "local_bash", description: "run b1", is_backgrounded: true, uuid: "ts" }, toolResult)
  await until(() => runs.background.length === 1)
  runs.setAwaited(["b1"], true)
  return { runs, running, push, ended }
}

test("a run that awaits a command goes on in the turn Claude Code starts when it ends, and reports once", async () => {
  const s = await runWithCommand()
  s.push(said("a1", "The tests run."), result("r1"), idle)
  await until(() => !s.runs.session.busy)
  expect(s.ended).toEqual([])
  s.push(commandList())
  await Bun.sleep(20)
  expect(s.ended).toEqual([])
  s.push({ type: "system", subtype: "task_updated", task_id: "b1", patch: { status: "completed", end_time: 1 }, uuid: "tu" }, { ...reported, task_id: "b1", tool_use_id: "call", output_file: "/tmp/b1" })
  s.push(woken, said("a2", "All tests pass."), result("r2", { origin: { kind: "task-notification" } }), idle)
  await until(() => s.ended.length > 0)
  expect(s.ended).toEqual(["All tests pass."])
  s.runs.close()
})

test("a run that fails as Claude Code exits lists no command as still running", async () => {
  const s = await runWithCommand()
  s.running.end()
  await until(() => s.ended.length > 0)
  expect(s.ended).toEqual(["failed, running: 0, Claude Code exited before it finished the turn. This work was lost when its process exited, and will not report back: the command “run b1”."])
})

test("a run held by an awaited command fails when Claude Code exits or dies, and names the command", async () => {
  for (const dies of [false, true]) {
    const s = await runWithCommand()
    s.push(said("a1", "I will report when it finishes."), result("r1"), idle)
    await until(() => !s.runs.session.busy)
    if (dies) s.running.fail(new Error("Claude Code process exited with code 1")); else s.running.end()
    await until(() => s.ended.length > 0)
    expect(s.ended).toEqual([`failed, running: 0, ${dies ? "Claude Code process exited with code 1." : "Claude Code exited."} This work was lost when its process exited, and will not report back: the command “run b1”.`])
  }
})

test("a run whose awaited command ended fails when Claude Code exits before the turn it owes", async () => {
  const s = await runWithCommand()
  s.push(said("a1", "I will report when it finishes."), result("r1"), idle)
  await until(() => !s.runs.session.busy)
  s.push(commandList())
  await until(() => s.runs.background.length === 0)
  expect(s.ended).toEqual([])
  s.running.end()
  await until(() => s.ended.length > 0)
  expect(s.ended).toEqual(["failed, running: 0, Claude Code exited. Its process exited before it replied to the work it waited on."])
})

test("a thread shows nothing when Claude Code exits while idle with a background command", async () => {
  const s = setup(), running = await started(s)
  running.push({ session_id: "s1", ...commandList("b1") })
  running.push(result("r1"))
  await until(() => !s.session.busy)
  running.end()
  await until(() => { const last = s.events.at(-1); return last?.kind === "background" && !last.tasks.length })
  expect(s.items().some((item) => item.type === "error")).toBe(false)
})
