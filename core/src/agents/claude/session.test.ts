import { expect, jest, test } from "bun:test"
import type { CanUseTool, Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import type { RunSettings, ThreadEvent, ThreadItem } from "@comet/protocol"
import type { SessionOptions } from "../agent"
import { until } from "../../test-support"
import { startTask } from "../tasks"
import { WAKE_LIMIT_MS } from "./owed-turn"
import { ClaudeSession } from "./session"

// The session looks for Claude Code before it starts a query. The fake query never runs it.
process.env.COMET_CLAUDE ||= "/usr/bin/true"

const DIR = "/work/app"
const SETTINGS: RunSettings = { agent: "claude", model: "default", permissionMode: "default" }

/** A query that yields the SDK messages a test pushes, and records the calls the session makes. */
class FakeQuery implements AsyncIterable<SDKMessage> {
  interrupts = 0
  closed = false
  private messages: SDKMessage[] = []
  private failure?: Error
  private ended = false
  private waiting?: { resolve: (result: IteratorResult<SDKMessage>) => void; reject: (error: Error) => void }

  constructor(
    readonly options: Options,
    /** The inbox the session gave the query. */
    readonly prompt?: AsyncIterable<SDKUserMessage>,
  ) {}

  push(message: object) {
    const waiting = this.waiting
    this.waiting = undefined
    if (waiting) waiting.resolve({ value: message as SDKMessage, done: false })
    else this.messages.push(message as SDKMessage)
  }

  /** Ends the stream without an error, as Claude Code's does when its process exits. */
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
  async setModel() {}
  async applyFlagSettings() {}
  async setPermissionMode() {}
  async stopTask() {}
  async getContextUsage() {
    return { percentage: 10, totalTokens: 20_000, maxTokens: 200_000 }
  }
  close() {
    this.closed = true
    this.end()
  }
}

function setup(resume?: string, onUnsent?: SessionOptions["onUnsent"], { idleMs, ephemeral, outputSchema, tools }: { idleMs?: number; ephemeral?: boolean; outputSchema?: Record<string, unknown>; tools?: SessionOptions["tools"] } = {}) {
  const events: ThreadEvent[] = []
  const queries: FakeQuery[] = []
  const run = ({ prompt, options }: { prompt?: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    const running = new FakeQuery(options ?? {}, prompt)
    queries.push(running)
    return running as unknown as Query
  }
  const renames: string[] = []
  const moves: string[] = []
  const sessionIds: (string | undefined)[] = []
  const session = new ClaudeSession(
    DIR,
    (event) => void events.push(event),
    {
      settings: SETTINGS,
      ...(resume ? { resume } : {}),
      onSessionId: (id) => void sessionIds.push(id),
      onSessionLost: () => void sessionIds.push(undefined),
      onRenamed: (title) => void renames.push(title),
      onMoved: (dir) => void moves.push(dir),
      ...(onUnsent ? { onUnsent } : {}),
      ...(ephemeral ? { ephemeral } : {}),
      ...(outputSchema ? { outputSchema } : {}),
      ...(tools ? { tools } : {}),
      onRateLimit: () => {},
      compactIdle: () => false,
    },
    run as never,
    idleMs,
  )
  const items = () => events.flatMap((event) => (event.kind === "item" ? [event.item] : []))
  const results = () => items().filter((item): item is Extract<ThreadItem, { type: "result" }> => item.type === "result")
  const statuses = () => events.flatMap((event) => (event.kind === "status" ? [event.busy] : []))
  return { session, events, queries, items, results, statuses, renames, moves, sessionIds }
}

/** Sends a message and waits for the session to start its query. */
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

test("connects Claude Code to Comet's tools, with time for a handed-off task", async () => {
  const tools = { url: "http://127.0.0.1:4000/mcp", authorization: "Bearer t", instructions: "Hand work to other agents." }
  const running = await started(setup(undefined, undefined, { tools }))
  expect(running.options.mcpServers).toEqual({ comet: { type: "http", url: tools.url, headers: { Authorization: "Bearer t" }, timeout: 3_900_000 } })
})

test("a turn Claude Code starts after a background task makes the tab busy until it ends", async () => {
  const s = setup()
  const running = await started(s)
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  // The order Claude Code sends live, recorded from 2.1.322.
  running.push({ type: "system", subtype: "task_notification", uuid: "tn1", session_id: "s1", task_id: "b1", status: "completed", summary: "Background command completed" })
  running.push({ type: "system", subtype: "init", uuid: "i2", session_id: "s1", model: "claude-opus-5-5" })
  await until(() => s.statuses().length === 3)
  expect(s.session.busy).toBe(true)
  expect(s.items().at(-1)).toMatchObject({ type: "user", text: "Background command completed", selfStarted: true })

  running.push(result("r2", { origin: { kind: "task-notification" } }))
  await until(() => s.statuses().length === 4)
  expect(s.statuses()).toEqual([true, false, true, false])
})

test("a steered message that cuts the turn's step keeps the turn going and hides that step's result", async () => {
  const s = setup()
  const running = await started(s)
  s.session.steer("Also check the tests")
  expect(s.items().at(-1)).toMatchObject({ type: "user", text: "Also check the tests", steered: true })

  running.push(result("cut", { terminal_reason: "aborted_streaming" }))
  running.push(result("r2"))
  await until(() => s.statuses().length === 2)
  expect(s.results().map((found) => found.id)).toEqual(["r2"])
  expect(s.statuses()).toEqual([true, false])
})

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
  expect(s.items().at(-1)).toMatchObject({ type: "text", id: "a1", text: "I will rewrite the", done: true, interrupted: true })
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

  // What Claude Code sent when a steer came 10 ms before the turn's result: the result, then a new turn that takes the steer.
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

test("a /rename names the tab once its result arrives", async () => {
  const s = setup()
  const running = await started(s)
  // The frames Claude Code sent for "/rename Probe title".
  running.push({ type: "system", subtype: "session_title_changed", title: "Probe title", uuid: "t1", session_id: "s1" })
  expect(s.renames).toEqual([])
  running.push(result("r1", { result: "Session renamed to: Probe title", local_command: "rename", num_turns: 0 }))
  await until(() => s.statuses().length === 2)
  expect(s.renames).toEqual(["Probe title"])

  // A later turn's result does not name it again.
  s.session.send("Hi")
  running.push(result("r2"))
  await until(() => s.statuses().length === 4)
  expect(s.renames).toEqual(["Probe title"])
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

/** Starts a background subagent and a background command in a turn that has ended. */
async function backgroundWork(s: ReturnType<typeof setup>, running: FakeQuery) {
  running.push({ type: "system", subtype: "task_started", uuid: "ts1", session_id: "s1", task_id: "t1", tool_use_id: "call1", task_type: "local_agent", description: "Find tests", is_backgrounded: true })
  running.push({ type: "system", subtype: "background_tasks_changed", uuid: "bt1", session_id: "s1", tasks: [{ task_id: "b1", task_type: "local_bash", description: "npm run dev" }] })
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
}

const lastSubagent = (s: ReturnType<typeof setup>) => s.events.findLast((event) => event.kind === "subagent")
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
    await until(() => lastSubagent(s)?.kind === "subagent" && lastSubagent(s)!.subagent.status === "stopped")
    expect(lastBackground(s)).toEqual({ kind: "background", tasks: [] })
  }
})

test("a steered message waits until Claude Code takes it in", async () => {
  const s = setup()
  const running = await started(s)
  s.session.steer("Also check the tests")
  const steer = s.items().at(-1)!
  expect(steer).toMatchObject({ type: "user", steered: true, waiting: true })

  // Claude Code holds a steer behind a running foreground tool. Frames that name other messages leave it waiting.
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
  // What Claude Code 2.1.325 sends for a call a stop cut off: an error, marked as rejected by the user.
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

/** The messages a query's inbox holds, in order. */
async function inbox(running: FakeQuery, count: number) {
  const read: unknown[] = []
  const messages = running.prompt![Symbol.asyncIterator]()
  while (read.length < count) {
    const { value } = await messages.next()
    read.push({ uuid: value.uuid, content: value.message.content, ...(value.priority ? { priority: value.priority } : {}) })
  }
  return read
}

for (const end of ["end", "fail"] as const) {
  test(`a steer Claude Code exits without reading (${end}) goes to the queue before the turn ends, and not to the next query`, async () => {
    // The window holds only a queue that has messages, so they must arrive while the turn still runs.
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
  })
}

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
  // The first turn's call was settled already, so it is not ended twice.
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
  // What Claude Code sends when the session behind --resume is gone, after T3 Code: an error result, then it exits.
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
  expect(unsent).toEqual([{ id: steer.id, text: "Also check the tests" }])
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

/** How long a test session waits idle before it closes Claude Code's process. */
const IDLE_MS = 20

/** Starts a session that closes its process when idle, and ends its first turn. */
async function idleAfterTurn() {
  const s = setup(undefined, undefined, { idleMs: IDLE_MS })
  const running = await started(s)
  running.push(result("r1"))
  await until(() => s.statuses().length === 2)
  return { s, running }
}

/** Waits past the idle time. */
const pastIdle = () => Bun.sleep(IDLE_MS * 4)

test("an idle session closes Claude Code's process, and shows nothing for it", async () => {
  const { s, running } = await idleAfterTurn()
  const shown = s.events.length
  await until(() => running.closed)
  await pastIdle()
  // The thread, the background card and the MCP list all stay as they were.
  expect(s.events).toHaveLength(shown)
  expect(s.session.busy).toBe(false)
})

test("a busy session keeps its process", async () => {
  const s = setup(undefined, undefined, { idleMs: IDLE_MS })
  const running = await started(s)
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
  running.push(result("r1"))
  await until(() => !s.session.busy)
  await pastIdle()
  expect(running.closed).toBe(false)
})

/** A task handed to Claude, whose subagent runs in the background. What the task ends with, once it has. */
async function taskWithSubagent(schema?: Record<string, unknown>) {
  let running!: FakeQuery
  const run = ({ options }: { options?: Options }) => (running = new FakeQuery(options ?? {})) as unknown as Query
  const open = (dir: string, emit: (event: ThreadEvent) => void, options: SessionOptions) => new ClaudeSession(dir, emit, { ...options, onRateLimit: () => {}, compactIdle: () => false }, run as never)
  const task = startTask({ open }, DIR, { settings: SETTINGS, ...(schema ? { outputSchema: schema } : {}) }, "Explore it.", { request: () => {} })
  let ended: string | undefined
  void task.done.then((outcome) => (ended = outcome.status === "completed" ? outcome.answer : outcome.status))
  await until(() => running !== undefined)
  const push = (...messages: object[]) => messages.forEach((message) => running.push({ session_id: "s1", ...message }))
  push({ type: "system", subtype: "task_started", task_id: "t1", task_type: "local_agent", description: "Explore", uuid: "ts" })
  return { task, running, push, ended: () => ended }
}

/** What Claude Code sent, recorded from 2.1.333. */
const said = (uuid: string, text: string) => ({ type: "assistant", uuid, parent_tool_use_id: null, message: { content: [{ type: "text", text }] } })
const toolResult = { type: "user", uuid: "tr", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call", content: "ok" }] } }
const reported = { type: "system", subtype: "task_notification", task_id: "t1", status: "completed", summary: "Found it", uuid: "tn" }
const idle = { type: "system", subtype: "session_state_changed", state: "idle", uuid: "st" }
const woken = { type: "system", subtype: "init", uuid: "i2", model: "claude-haiku-5-5" }

test("a task whose subagent reports while the last text is written waits for the turn that uses the report", async () => {
  const s = await taskWithSubagent()
  expect(s.running.options.env).toMatchObject({ CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1", PATH: process.env.PATH })
  s.push(toolResult, reported, said("a1", "The subagent still runs."), result("r1"))
  await Bun.sleep(30)
  expect(s.ended()).toBeUndefined()
  s.push(woken, said("a2", "It found three callers."), result("r2", { origin: { kind: "task-notification" } }))
  await Bun.sleep(30)
  // Another report may have come as that turn ended, so it waits for Claude Code to say that it rests.
  expect(s.ended()).toBeUndefined()
  s.push(idle)
  await until(() => s.ended() !== undefined)
  expect(s.ended()).toBe("It found three callers.")
  expect(s.running.closed).toBe(true)
})

test("a task whose subagent reported before a tool's result ends with its turn, since that turn read the report", async () => {
  const s = await taskWithSubagent()
  s.push(reported, toolResult, said("a1", "Three callers."), result("r1"))
  await until(() => s.ended() !== undefined)
  expect(s.ended()).toBe("Three callers.")
})

test("a task with a schema does not take its last tool result, which is its output's, as a sign that the report was read", async () => {
  const s = await taskWithSubagent({ type: "object" })
  s.push(reported, toolResult, said("a1", "Draft."), result("r1"))
  await Bun.sleep(30)
  expect(s.ended()).toBeUndefined()
  s.push(idle)
  await until(() => s.ended() === "Draft.")
})

test("a task whose subagent's report starts no turn ends once Claude Code rests, or once the wait is over", async () => {
  const rested = await taskWithSubagent()
  rested.push(reported, said("a1", "Done."), result("r1"), idle)
  await until(() => rested.ended() === "Done.")

  const silent = await taskWithSubagent()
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

test("a task that waits for a turn ends at once when it is stopped, and when Claude Code exits", async () => {
  const stopped = await taskWithSubagent()
  stopped.push(reported, said("a1", "Done."), result("r1"))
  await Bun.sleep(30)
  stopped.task.stop()
  await until(() => stopped.ended() === "stopped")

  const exited = await taskWithSubagent()
  exited.push(reported, said("a1", "Done."), result("r1"))
  await Bun.sleep(30)
  expect(exited.ended()).toBeUndefined()
  exited.running.end()
  await until(() => exited.ended() === "Done.")
})

test("a task ends with its turn whatever a background command reports", async () => {
  const s = await taskWithSubagent()
  s.push({ type: "system", subtype: "task_started", task_id: "b1", task_type: "local_bash", description: "sleep", uuid: "ts2" }, reported, toolResult, { ...reported, task_id: "b1" }, said("a1", "Done."), result("r1"))
  await until(() => s.ended() === "Done.")
})
