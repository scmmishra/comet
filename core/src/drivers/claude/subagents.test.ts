import type { Subagent, ThreadEvent, ThreadItem } from "@comet/protocol"
import { expect, test } from "bun:test"
import { OwedTurn, Subagents } from "./subagents"

const DIR = "/work/comet"

function foldSubagents(events: readonly ThreadEvent[]): Map<string, Subagent> {
  const byId = new Map<string, Subagent>()
  for (const event of events) {
    if (event.kind === "subagent") {
      byId.set(event.subagent.id, event.subagent)
    } else if (event.kind === "subagent.meta") {
      const prev = byId.get(event.subagent.id)
      byId.set(event.subagent.id, { ...event.subagent, items: prev?.items ?? [] })
    } else if (event.kind === "subagent.items") {
      const prev = byId.get(event.id)
      if (!prev) continue
      const items = new Map<string, ThreadItem>(prev.items.map((i) => [i.id, i]))
      for (const i of event.items) items.set(i.id, i)
      byId.set(event.id, { ...prev, items: [...items.values()], ...(event.toolUses !== undefined ? { toolUses: event.toolUses } : {}) })
    } else if (event.kind === "subagent.items.remove") {
      const prev = byId.get(event.id)
      if (!prev) continue
      const gone = new Set(event.ids)
      byId.set(event.id, { ...prev, items: prev.items.filter((i) => !gone.has(i.id)) })
    }
  }
  return byId
}

const latestSubagent = (events: readonly ThreadEvent[], id?: string) => {
  const byId = foldSubagents(events)
  return id ? byId.get(id)! : [...byId.values()].at(-1)!
}

test("tracks a subagent from its start, through its forwarded steps and progress, to its end", () => {
  const events: ThreadEvent[] = []
  const subagents = new Subagents(DIR, (event) => events.push(event))
  const last = () => latestSubagent(events)
  const message = (value: object) => value as never

  subagents.handle(message({ type: "system", subtype: "task_started", task_id: "t1", tool_use_id: "call1", task_type: "local_agent", description: "Find tests", subagent_type: "Explore", prompt: "Find the tests" }), 1000)
  expect(last()).toMatchObject({ id: "t1", description: "Find tests", type: "Explore", status: "running", startedAt: 1000, items: [] })

  subagents.handle(message({ type: "assistant", uuid: "a1", parent_tool_use_id: "call1", message: { content: [{ type: "tool_use", id: "x1", name: "Bash", input: { command: "ls" } }] } }), 1100)
  subagents.handle(message({ type: "user", uuid: "u1", parent_tool_use_id: "call1", message: { content: [{ type: "tool_result", tool_use_id: "x1", content: "core" }] } }), 1200)
  expect(last().items).toEqual([{ type: "tool", id: "x1", name: "Bash", summary: "ls", result: { output: "core", isError: false }, kind: "command", label: "Ran ls" }])

  subagents.handle(message({ type: "system", subtype: "task_progress", task_id: "t1", description: "Find tests", usage: { total_tokens: 10, tool_uses: 1, duration_ms: 200 }, summary: "Listing folders" }), 1300)
  expect(last()).toMatchObject({ toolUses: 1, summary: "Listing folders" })

  subagents.handle(message({ type: "system", subtype: "task_notification", task_id: "t1", status: "completed", output_file: "", summary: "Found 12 tests" }), 2000)
  expect(last()).toMatchObject({ status: "completed", endedAt: 2000, summary: "Found 12 tests" })
})

test("leaves out tasks that are not agents, and messages from tool calls it does not know", () => {
  const events: ThreadEvent[] = []
  const subagents = new Subagents(DIR, (event) => events.push(event))
  subagents.handle({ type: "system", subtype: "task_started", task_id: "s1", task_type: "local_bash", description: "npm run dev" } as never)
  subagents.handle({ type: "assistant", uuid: "a1", parent_tool_use_id: "unknown", message: { content: [{ type: "text", text: "hi" }] } } as never)
  expect(events).toEqual([])
})

test("a subagent's streamed parts do not reach its card", () => {
  const events: ThreadEvent[] = []
  const subagents = new Subagents(DIR, (event) => events.push(event))
  subagents.handle({ type: "system", subtype: "task_started", task_id: "t1", tool_use_id: "call1", task_type: "local_agent", description: "Find tests" } as never, 1)
  subagents.handle({ type: "stream_event", uuid: "s1", parent_tool_use_id: "call1", event: { type: "message_start" } } as never, 2)
  expect(events).toHaveLength(1)
})

test("keeps a subagent's summary until a later frame brings a new one, and takes its tool uses from the end", () => {
  const events: ThreadEvent[] = []
  const subagents = new Subagents(DIR, (event) => events.push(event))
  const last = () => latestSubagent(events)
  subagents.handle({ type: "system", subtype: "task_started", task_id: "t1", tool_use_id: "call1", task_type: "local_agent", description: "Find tests" } as never, 1)
  subagents.handle({ type: "system", subtype: "task_progress", task_id: "t1", description: "Find tests", usage: { total_tokens: 10, tool_uses: 1, duration_ms: 200 }, summary: "Listing folders" } as never, 2)
  subagents.handle({ type: "system", subtype: "task_progress", task_id: "t1", description: "Find tests", usage: { total_tokens: 20, tool_uses: 2, duration_ms: 300 } } as never, 3)
  expect(last()).toMatchObject({ toolUses: 2, summary: "Listing folders" })
  subagents.handle({ type: "system", subtype: "task_notification", task_id: "t1", status: "completed", output_file: "", usage: { total_tokens: 30, tool_uses: 5, duration_ms: 400 } } as never, 4)
  expect(last()).toMatchObject({ status: "completed", endedAt: 4, toolUses: 5, summary: "Listing folders" })
  expect(subagents.running).toBe(false)
})

test("follows a subagent's updates: a move to the background, a new description and its end", () => {
  const events: ThreadEvent[] = []
  const subagents = new Subagents(DIR, (event) => events.push(event))
  const latest = (id: string) => latestSubagent(events, id)
  const start = (id: string) => subagents.handle({ type: "system", subtype: "task_started", task_id: id, tool_use_id: `call-${id}`, task_type: "local_agent", description: "Find tests" } as never, 1)
  const updated = (id: string, patch: object, now: number) => subagents.handle({ type: "system", subtype: "task_updated", task_id: id, patch } as never, now)

  start("t1")
  updated("t1", { is_backgrounded: true }, 2)
  expect(latest("t1")).toMatchObject({ status: "running", background: true })
  updated("t1", { status: "running", description: "Find the slow tests" }, 3)
  expect(latest("t1")).toMatchObject({ status: "running", background: true, description: "Find the slow tests" })
  expect(latest("t1").endedAt).toBeUndefined()
  updated("t1", { is_backgrounded: false }, 4)
  expect(latest("t1").background).toBe(false)
  updated("t1", { status: "killed", end_time: 900 }, 5)
  expect(latest("t1")).toMatchObject({ status: "stopped", endedAt: 900, description: "Find the slow tests" })

  start("t2")
  updated("t2", { status: "failed" }, 50)
  expect(latest("t2")).toMatchObject({ status: "failed", endedAt: 50 })
  start("t3")
  updated("t3", { status: "completed", end_time: 60 }, 70)
  expect(latest("t3")).toMatchObject({ status: "completed", endedAt: 60 })
})

test("runs while a subagent runs, and stops the running ones once the process is gone", () => {
  const events: ThreadEvent[] = []
  const subagents = new Subagents(DIR, (event) => events.push(event))
  const start = (id: string) => subagents.handle({ type: "system", subtype: "task_started", task_id: id, tool_use_id: `call-${id}`, task_type: "local_agent", description: "Find tests" } as never, 1)
  expect(subagents.running).toBe(false)
  start("t1")
  start("t2")
  subagents.handle({ type: "system", subtype: "task_notification", task_id: "t2", status: "completed", output_file: "" } as never, 2)
  expect(subagents.running).toBe(true)

  const before = events.length
  subagents.stopRunning(9000)
  expect(events.slice(before)).toEqual([{ kind: "subagent.meta", subagent: expect.objectContaining({ id: "t1", status: "stopped", endedAt: 9000 }) }])
  expect(subagents.running).toBe(false)
})

test("a resumed subagent keeps its type when the new start does not name one", () => {
  const events: ThreadEvent[] = []
  const subagents = new Subagents(DIR, (event) => events.push(event))
  const last = () => latestSubagent(events)
  subagents.handle({ type: "system", subtype: "task_started", task_id: "t1", run_id: "r1", tool_use_id: "callA", task_type: "local_agent", description: "Reply", subagent_type: "Explore" } as never, 1)
  subagents.handle({ type: "system", subtype: "task_started", task_id: "t1", run_id: "r2", tool_use_id: "callB", task_type: "local_agent", description: "Reply" } as never, 2)
  expect(last()).toMatchObject({ status: "running", type: "Explore" })
})

test("drops a subagent's step once a later message of its own replaces it", () => {
  const events: ThreadEvent[] = []
  const subagents = new Subagents(DIR, (event) => events.push(event))
  const last = () => latestSubagent(events)
  subagents.handle({ type: "system", subtype: "task_started", task_id: "t1", tool_use_id: "call1", task_type: "local_agent", description: "Find tests" } as never, 1)
  subagents.handle({ type: "assistant", uuid: "a1", parent_tool_use_id: "call1", message: { content: [{ type: "text", text: "Refused" }] } } as never, 2)
  subagents.handle({ type: "assistant", uuid: "a2", parent_tool_use_id: "call1", supersedes: ["a1"], message: { content: [{ type: "text", text: "Found them" }] } } as never, 3)
  expect(last().items).toEqual([{ type: "text", id: "a2:0", text: "Found them", done: true, at: 3 }])
})

test("a resumed subagent keeps its steps, drops how it ended, and its new tool call reaches it", () => {
  const events: ThreadEvent[] = []
  const subagents = new Subagents(DIR, (event) => events.push(event))
  const last = () => latestSubagent(events)
  const message = (value: object) => value as never
  const started = (tool: string, run: string, prompt: string) =>
    message({ type: "system", subtype: "task_started", task_id: "t1", run_id: run, tool_use_id: tool, task_type: "local_agent", description: "Reply", subagent_type: "general-purpose", is_backgrounded: true, prompt })
  const reply = (tool: string, uuid: string, text: string) => message({ type: "assistant", uuid, parent_tool_use_id: tool, message: { content: [{ type: "text", text }] } })
  const notified = (run: string, summary: string) => message({ type: "system", subtype: "task_notification", task_id: "t1", run_id: run, status: "completed", output_file: "", summary })

  subagents.handle(started("callA", "r1", "Say ALPHA"), 1000)
  subagents.handle(reply("callA", "a1", "ALPHA"), 1100)
  subagents.handle(notified("r1", "ALPHA"), 1200)
  expect(last()).toMatchObject({ status: "completed", endedAt: 1200, summary: "ALPHA" })

  subagents.handle(started("callB", "r2", "Say BETA"), 5000)
  const resumed = last()
  expect(resumed).toMatchObject({ id: "t1", status: "running", startedAt: 1000, prompt: "Say ALPHA", background: true })
  expect([resumed.endedAt, resumed.summary]).toEqual([undefined, undefined])
  expect(resumed.items.map((item) => item.id)).toEqual(["a1:0"])

  subagents.handle(reply("callB", "a2", "BETA"), 5100)
  expect(last().items.map((item) => item.id)).toEqual(["a1:0", "a2:0"])

  subagents.handle(notified("r1", "ALPHA"), 5150)
  expect(last().status).toBe("running")

  subagents.handle(notified("r2", "BETA"), 5200)
  expect(last()).toMatchObject({ status: "completed", endedAt: 5200, summary: "BETA" })
  expect(
    events.every((event) =>
      event.kind === "subagent.meta" ? event.subagent.id === "t1" : event.kind === "subagent.items" || event.kind === "subagent.items.remove" ? event.id === "t1" : true,
    ),
  ).toBe(true)
})

test("shows a forked skill as a subagent with its steps, though its frames name no tool call and come after its end", () => {
  const events: ThreadEvent[] = []
  const subagents = new Subagents(DIR, (event) => events.push(event))
  const last = () => latestSubagent(events)
  const fork = "forked-command-fork-probe"
  subagents.handle({ type: "system", subtype: "task_started", task_id: "t1", description: "/fork-probe", prompt: "go", subagent_type: "general-purpose", task_type: "local_agent", skip_transcript: true, ambient: true } as never, 1)
  expect(last()).toMatchObject({ id: "t1", description: "/fork-probe", status: "running" })
  subagents.handle({ type: "system", subtype: "task_notification", task_id: "t1", status: "completed", summary: "/fork-probe", output_file: "" } as never, 2)
  subagents.handle({ type: "user", uuid: "u1", parent_tool_use_id: fork, message: { role: "user", content: [{ type: "text", text: "go" }] } } as never, 3)
  subagents.handle({ type: "assistant", uuid: "a1", parent_tool_use_id: fork, message: { content: [{ type: "tool_use", id: "x1", name: "Bash", input: { command: "cat hello.txt" } }] } } as never, 4)
  subagents.handle({ type: "user", uuid: "u2", parent_tool_use_id: fork, message: { content: [{ type: "tool_result", tool_use_id: "x1", content: "greetings" }] } } as never, 5)
  expect(last()).toMatchObject({ status: "completed", items: [{ id: "x1", label: "Ran cat", result: { output: "greetings" } }] })
})

test("leaves out an ambient task that is not a forked skill", () => {
  const events: ThreadEvent[] = []
  const subagents = new Subagents(DIR, (event) => events.push(event))
  subagents.handle({ type: "system", subtype: "task_started", task_id: "t1", tool_use_id: "call1", description: "Watch the logs", task_type: "local_agent", ambient: true } as never, 1)
  subagents.handle({ type: "system", subtype: "task_started", task_id: "t2", description: "/fork-probe", task_type: "local_agent", spawn_depth: 2, ambient: true } as never, 1)
  expect(events).toEqual([])
})

test("lists the tool calls of the running top-level subagents in the foreground, which a steer moves to the background", () => {
  const subagents = new Subagents(DIR, () => {})
  const start = (id: string, extra: object = {}) =>
    subagents.handle({ type: "system", subtype: "task_started", task_id: id, tool_use_id: `call-${id}`, task_type: "local_agent", description: "Find tests", is_backgrounded: false, ...extra } as never, 1)
  start("t1")
  start("t2", { is_backgrounded: true })
  start("t3", { spawn_depth: 2 })
  start("t4")
  subagents.handle({ type: "system", subtype: "task_updated", task_id: "t4", patch: { is_backgrounded: true } } as never, 2)
  start("t5")
  subagents.handle({ type: "system", subtype: "task_notification", task_id: "t5", status: "completed", output_file: "" } as never, 2)
  subagents.handle({ type: "system", subtype: "task_started", task_id: "t6", description: "/fork-probe", task_type: "local_agent", ambient: true } as never, 1)
  expect(subagents.foregroundCalls).toEqual(["call-t1"])
})

const level = (...tasks: { task_id: string; task_type?: string; parent_task_id?: string; ambient?: boolean }[]) =>
  ({ type: "system", subtype: "background_tasks_changed", tasks: tasks.map((task) => ({ task_type: "local_bash", description: "bun test", ...task })), uuid: "u", session_id: "s" }) as never
const ended = (id: string) => ({ type: "system", subtype: "task_notification", task_id: id, tool_use_id: "call", status: "completed", output_file: "/tmp/out", summary: "Background command completed", uuid: "n", session_id: "s" }) as never
const toolResult = { type: "user", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call", content: "ok" }] } } as never
const idle = { type: "system", subtype: "session_state_changed", state: "idle", uuid: "i", session_id: "s" } as never
const init = { type: "system", subtype: "init", uuid: "w", session_id: "s" } as never

test("a turn is owed from the moment a command leaves the list, until Claude Code starts it or rests", async () => {
  for (const settles of [init, idle]) {
    const owed = new OwedTurn(false, true)
    owed.handle(level({ task_id: "b1" }, { task_id: "b2" }))
    expect(owed.wait()).toBeUndefined()
    owed.handle(level({ task_id: "b2" }))
    const waiting = owed.wait()
    expect(waiting).toBeDefined()
    owed.handle(ended("b1"))
    owed.handle(settles)
    await waiting
  }
})

test("a turn that got a tool's result after a command ended read its report, unless the report came later", () => {
  const owed = new OwedTurn(false, true)
  for (const message of [level({ task_id: "b1" }), level(), ended("b1"), toolResult]) owed.handle(message)
  expect(owed.wait()).toBeUndefined()
  owed.handle(ended("b1"))
  expect(owed.wait()).toBeDefined()
  owed.settle()
})

test("no turn is owed for a subagent's own command, housekeeping, a command of a process that is gone, or in a one-shot session", () => {
  const owed = new OwedTurn(false, true), oneShot = new OwedTurn(false, false)
  for (const message of [level({ task_id: "b1", parent_task_id: "a1" }, { task_id: "w1", ambient: true }), level()]) owed.handle(message)
  expect(owed.wait()).toBeUndefined()
  owed.handle(level({ task_id: "b2" }))
  owed.reset()
  owed.handle(level())
  expect(owed.wait()).toBeUndefined()
  for (const message of [level({ task_id: "b1" }), level(), ended("b1")]) oneShot.handle(message)
  expect(oneShot.wait()).toBeUndefined()
})
