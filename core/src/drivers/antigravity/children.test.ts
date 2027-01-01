import { expect, test } from "bun:test"
import type { ThreadEvent, ThreadItem } from "@comet/protocol"
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tempFolder, until, useTempHome } from "../../test-support"
import type { ToolCall } from "./protocol"
import { recordsOf } from "./brain"
import { AntigravitySubagents, childCallTitle, childrenAtWork, extractChildLaunch, readChildren, readChildrenAsync, readChildTranscript, readChildTranscriptAsync, newTranscript, startsChildren } from "./children"
import { brainFolder } from "./home"

useTempHome()

const ROOT = "0b1f8d3e-1111-4a5b-8c7d-000000000001"
let children = 0
const nextChild = () => `0b1f8d3e-2222-4a5b-8c7d-${String(++children).padStart(12, "0")}`

function write(session: string, path: string, body: unknown) {
  const file = join(brainFolder(session), ".system_generated", path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body))
}

function child(state = "SUBAGENT_STATE_ALIVE", root = ROOT) {
  const id = nextChild()
  write(root, `subagents/${id}.json`, { conversationId: id, subagentDescriptor: { typeName: "research", role: "Researcher" }, state })
  write(id, "messages/launch.json", { sender: root, timestamp: "2026-12-01T10:00:00Z", content: "Count lines", sourceMetadata: { tool: { conversationId: root, toolCall: { id: "call_1", name: "invoke_subagent" } } } })
  return id
}

const call = (title: string, extra: Partial<ToolCall> = {}): ToolCall => ({ toolCallId: "c1", title, kind: "other", ...extra })

test("knows the calls that start agy's own subagents, as T3 Code names them", () => {
  for (const title of ["Run invoke_subagent", "Running invoke_subagent", "Run invoke_subagent?", "Running start_subagent", "Run start_subagent?"]) expect(startsChildren(call(title))).toBe(true)
  expect(startsChildren(call("Run invoke_subagent", { kind: "execute" }))).toBe(false)
  expect(startsChildren(call("Run invoke_subagent", { _meta: { is_mcp_tool_call: true } }))).toBe(false)
  const swarm = (action: string, meta = true) => call("Run swarm", meta ? { _meta: { antigravity: { swarm: { tool: "swarm", action } } } } : { rawInput: { action } })
  expect(startsChildren(swarm("add"))).toBe(true)
  expect(startsChildren(swarm("Add", false))).toBe(true)
  expect(startsChildren(swarm("status"))).toBe(false)
  expect(startsChildren(call("Post", { _meta: { antigravity: { swarm: { tool: "post_message", action: "add" } } } }))).toBe(false)
  expect(startsChildren(call("Run ls"))).toBe(false)
})

test("names a call that starts a subagent by the role or the task agy gave it", () => {
  const prompt = "Inspect the repository at `/repo` to see how it signs in.\n\nFind and report the files."
  expect(childCallTitle(call("Run invoke_subagent", { rawInput: { Prompt: prompt, Role: "Auth Researcher", TypeName: "research" } }))).toBe("Started a subagent: Auth Researcher")
  expect(childCallTitle(call("Running start_subagent", { rawInput: { Prompt: prompt } }))).toBe("Started a subagent: Inspect the repository at `/repo` to see how it signs in.")
  expect(childCallTitle(call("Run invoke_subagent", { rawInput: { Role: '"Auth Researcher"' } }))).toBe("Started a subagent: Auth Researcher")
  expect(childCallTitle(call("Run invoke_subagent?"))).toBe("Started a subagent")
  expect(childCallTitle(call("Run invoke_subagent", { _meta: { is_mcp_tool_call: true } }))).toBeUndefined()
  expect(childCallTitle(call("Run ls"))).toBeUndefined()
})

test("names a swarm call by what it does, as T3 Code does", () => {
  const swarm = (input: Record<string, unknown>, title = "Run swarm", meta = true) => call(title, { rawInput: input, ...(meta ? { _meta: { antigravity: { swarm: { tool: "swarm", action: input.action } } } } : {}) })
  expect(childCallTitle(swarm({ action: "add", tasks: ["a", "b", "c"] }))).toBe("Add 3 swarm workers")
  expect(childCallTitle(swarm({ action: "add", n: 2, name: "@tester" }))).toBe("Add 2 swarm workers (@tester-1..2)")
  expect(childCallTitle(swarm({ action: "add", name: "tester" }))).toBe("Add swarm worker @tester")
  expect(childCallTitle(swarm({ action: "kill", name: "tester" }))).toBe("Stop swarm worker @tester")
  expect(childCallTitle(swarm({ action: "status" }))).toBe("Check swarm status")
  expect(childCallTitle(swarm({ action: "model", name: "a", model: "flash" }))).toBe("Switch @a model to flash")
  expect(childCallTitle(swarm({ action: "channel", op: "create", channel: "#ops" }))).toBe("Swarm channel create #ops")
  expect(childCallTitle(swarm({ action: "dance" }))).toBe("Run swarm")
  expect(childCallTitle(swarm({ action: "add", n: 3 }, "Running swarm", false))).toBe("Add 3 swarm workers")
  expect(childCallTitle(swarm({ action: "add", n: 3 }, "Add workers"))).toBeUndefined()
})

test("a child works until its report, or the runtime's notice that it went idle, is in the parent's inbox, or it was killed", () => {
  expect(childrenAtWork(ROOT)).toBe(false)
  const reporting = child()
  expect(childrenAtWork(ROOT)).toBe(true)
  write(ROOT, "messages/report.json", { id: "report", sender: reporting, timestamp: "2026-12-01T10:05:00Z", priority: "MESSAGE_PRIORITY_HIGH", content: "42 lines" })
  expect(childrenAtWork(ROOT)).toBe(false)

  const idle = child()
  expect(childrenAtWork(ROOT)).toBe(true)
  write(ROOT, "messages/idle.json", { id: "idle", sender: "system", content: `Subagent ${idle} has gone idle.`, sourceMetadata: { conversationId: idle } })
  expect(childrenAtWork(ROOT)).toBe(false)

  child("SUBAGENT_STATE_KILLED")
  expect(childrenAtWork(ROOT)).toBe(false)

  write(reporting, "messages/follow-up.json", { sender: ROOT, timestamp: "2026-12-01T10:06:00Z", content: "Now count words" })
  expect(childrenAtWork(ROOT)).toBe(true)
})

test("the runtime's notice that it stopped every subagent ends each child started before it, though agy leaves their records alive", () => {
  // As agy 1.5 wrote them on a user's Mac: the record stays ALIVE, and the child never writes to the parent.
  const root = "0b1f8d3e-7777-4a5b-8c7d-000000000001"
  const stopped = child(undefined, root)
  expect(childrenAtWork(root)).toBe(true)
  const notice = (name: string, reason: string, timestamp: string) =>
    write(root, `messages/${name}.json`, {
      id: name,
      recipient: root,
      sender: "system",
      priority: "MESSAGE_PRIORITY_LOW",
      timestamp,
      hideFromUser: true,
      content: `[Notice] All your subagents and background tasks have been stopped due to ${reason}. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.`,
    })
  notice("n1", "user force cancellation", "2026-12-01T11:00:00Z")
  expect(childrenAtWork(root)).toBe(false)
  const later = child(undefined, root)
  write(later, "messages/launch.json", { sender: root, timestamp: "2026-12-01T12:00:00Z", content: "Count words" })
  expect(childrenAtWork(root)).toBe(true)
  notice("n2", "server restart", "2026-12-01T13:00:00Z")
  expect(childrenAtWork(root)).toBe(false)
  write(stopped, "messages/revive.json", { sender: root, timestamp: "2026-12-01T14:00:00Z", content: "Go on" })
  expect(childrenAtWork(root)).toBe(true)
  const other = "0b1f8d3e-8888-4a5b-8c7d-000000000001"
  child(undefined, other)
  write(other, "messages/n.json", { sender: "system", priority: "MESSAGE_PRIORITY_LOW", timestamp: "2026-12-01T11:00:00Z", content: "[Notice] Something else happened." })
  expect(childrenAtWork(other)).toBe(true)
})

test("swarm workers work as the swarm's roster says, whatever they posted to the parent", () => {
  const root = "0b1f8d3e-3333-4a5b-8c7d-000000000001"
  const worker = nextChild()
  const roster = (member: Record<string, unknown>) => write(root, "swarm/members.json", { members: { lead: { conversation_id: root, role: "coordinator" }, "counter-1": { conversation_id: worker, role: "worker", ...member } } })
  roster({ phase: "RUNNING" })
  write(root, "messages/notice.json", { sender: worker, content: "Posted to the board" })
  expect(childrenAtWork(root)).toBe(true)
  for (const done of [{ killed: true }, { desired_state: "KILLED" }, { phase: "STOPPED" }, { wake_mode: "mentions" }]) {
    roster(done)
    expect(childrenAtWork(root)).toBe(false)
  }
})

test("a session that works in another's swarm has none of its workers", async () => {
  const [lead, worker] = [nextChild(), nextChild()]
  write(worker, "swarm/members.json", { members: { coordinator: { conversation_id: lead, role: "coordinator" }, "coder-1": { conversation_id: worker, role: "worker", phase: "RUNNING" }, "coder-2": { conversation_id: nextChild(), role: "worker", phase: "RUNNING" } } })
  expect(readChildren(worker)).toEqual([])
  expect(await readChildrenAsync(worker)).toEqual([])
})

test("says no work when it cannot tell: records in a shape it does not know, files it cannot read, links, or an id that is not agy's", () => {
  expect(childrenAtWork("../../etc")).toBe(false)

  const broken = "0b1f8d3e-4444-4a5b-8c7d-000000000001"
  child(undefined, broken)
  write(broken, "messages/odd.json", { content: "no sender" })
  expect(childrenAtWork(broken)).toBe(false)

  const linked = "0b1f8d3e-5555-4a5b-8c7d-000000000001"
  child(undefined, linked)
  const elsewhere = tempFolder("agy-inbox")
  writeFileSync(join(elsewhere, "m.json"), JSON.stringify({ sender: "someone" }))
  mkdirSync(join(brainFolder(linked), ".system_generated", "messages"))
  symlinkSync(join(elsewhere, "m.json"), join(brainFolder(linked), ".system_generated", "messages", "m.json"))
  expect(childrenAtWork(linked)).toBe(false)

  const roster = "0b1f8d3e-6666-4a5b-8c7d-000000000001"
  write(roster, "swarm/members.json", "{ not json")
  expect(childrenAtWork(roster)).toBe(false)
})

test("reads detached subagents and swarm workers with status, summary, and timestamps", () => {
  const root = "0b1f8d3e-9999-4a5b-8c7d-000000000001"
  const doneChild = child(undefined, root)
  write(root, "messages/report.json", { id: "r1", sender: doneChild, timestamp: "2026-12-01T10:05:00Z", content: "Found 3 bugs\nDetails follow." })
  const stoppedChild = child("SUBAGENT_STATE_KILLED", root)
  const worker = nextChild()
  write(root, "swarm/members.json", {
    members: {
      coordinator: { conversation_id: root, role: "coordinator" },
      "coder-1": { conversation_id: worker, role: "worker", phase: "RUNNING" },
    },
  })
  const snapshots = readChildren(root)!
  expect(snapshots).toEqual([
    { id: worker, description: "@coder-1", type: "swarm", status: "running" },
    {
      id: doneChild,
      description: "Researcher",
      type: "research",
      status: "completed",
      endedAt: Date.parse("2026-12-01T10:05:00Z"),
      summary: "Found 3 bugs",
    },
    { id: stoppedChild, description: "Researcher", type: "research", status: "stopped" },
  ])
})

test("extracts launch metadata and conversationIds from subagent calls", () => {
  expect(
    extractChildLaunch(
      call("Run invoke_subagent", {
        status: "completed",
        rawInput: { Role: '"Security Auditor"', TypeName: '"research"', Prompt: '"Check auth flow"' },
        rawOutput: { conversationId: "0b1f8d3e-aaaa-4a5b-8c7d-000000000001" },
      }),
    ),
  ).toEqual({
    description: "Security Auditor",
    type: "research",
    prompt: "Check auth flow",
    ids: ["0b1f8d3e-aaaa-4a5b-8c7d-000000000001"],
  })
  expect(
    extractChildLaunch(
      call("Run invoke_subagent", {
        status: "in_progress",
        rawInput: { Role: "Explorer", Prompt: "Scan files" },
        content: [{ type: "content", content: { type: "text", text: '{"conversationId":"0b1f8d3e-bbbb-4a5b-8c7d-000000000002"}' } }],
      }),
    ),
  ).toEqual({
    description: "Explorer",
    prompt: "Scan files",
    ids: ["0b1f8d3e-bbbb-4a5b-8c7d-000000000002"],
  })
  expect(extractChildLaunch(call("Run ls"))).toBeUndefined()
})

test("incrementally parses child transcript JSONL without reading incomplete lines", () => {
  const childId = "0b1f8d3e-cccc-4a5b-8c7d-000000000001"
  const line1 = JSON.stringify({
    step_index: 1,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    model: "gemini-4-neon",
    thinking: "**Scanning**\nLooking at files.",
    tool_calls: [{ name: "read_file", args: { Path: '"/repo/a.ts"' } }, { name: "run_command", args: { CommandLine: '"bun test"' } }],
    content: "Checked a.ts.",
  })
  write(childId, "logs/transcript.jsonl", `${line1}\n{"step_index":2,"type":"PLANNER_RESPONSE"`)
  const state = newTranscript()
  const first = readChildTranscript(childId, state)
  expect(first.model).toBe("gemini-4-neon")
  expect(first.items).toMatchObject([
    { type: "thinking", label: "Scanning" },
    { type: "tool", name: "Read", kind: "read", summary: "/repo/a.ts" },
    { type: "tool", name: "Bash", kind: "command", summary: "bun test" },
    { type: "text", text: "Checked a.ts.", done: true },
  ])
  const prevOffset = state.offset
  expect(prevOffset).toBe(Buffer.byteLength(`${line1}\n`, "utf8"))
  expect(readChildTranscript(childId, state).items).toEqual([])
  expect(state.offset).toBe(prevOffset)
  expect(readChildTranscript("../escape", newTranscript()).items).toEqual([])
  expect(readChildTranscript("missing-child", newTranscript()).items).toEqual([])
})

const answer = (step_index: number, tool_calls: readonly { name: string; args?: object }[], content?: string) => ({ step_index, type: "PLANNER_RESPONSE", status: "DONE", tool_calls, ...(content ? { content } : {}) })
const result = (step_index: number, content: string, extra: object = {}) => ({ step_index, type: "GENERIC", status: "DONE", content, ...extra })
const command = (line: string) => ({ name: "run_command", args: { CommandLine: JSON.stringify(line) } })

function transcriptReader() {
  const id = nextChild(), state = newTranscript(), lines: object[] = [], items = new Map<string, ThreadItem>()
  const read = (...added: object[]) => {
    lines.push(...added)
    write(id, "logs/transcript.jsonl", lines.map((line) => `${JSON.stringify(line)}\n`).join(""))
    for (const item of readChildTranscript(id, state).items) items.set(item.id, item)
    return [...items.values()]
  }
  return { read, state }
}

test("gives each step of a subagent its own result, as it comes in", () => {
  const { read } = transcriptReader()
  const calls = answer(1, [{ name: "read_file", args: { Path: '"/repo/a.ts"' } }, command("jest"), command("eslint"), { name: "write_to_file", args: { TargetFile: '"/repo/b.ts"' } }])
  expect(read(calls).map((item) => item.type === "tool" && [item.label, item.result])).toEqual([["Read /repo/a.ts", undefined], ["Running jest", undefined], ["Running eslint", undefined], ["Edited /repo/b.ts", undefined]])

  read(result(2, "Created At: 2026-12-06T11:24:12+05:30\nCompleted At: 2026-12-06T11:24:13+05:30\nCommand exited with code 1."), { step_index: 3, type: "CHECKPOINT", content: "Summary" }, result(4, "3 pass"))
  const steps = read(result(5, "Created At: 2026-12-06T11:24:12+05:30\nCommand exited with code 2.\n\nCommand output:\nerror"), result(6, "Encountered error", { status: "ERROR", error: "No such folder" })).filter((item) => item.type === "tool")
  expect(steps.map((step) => [step.label, step.result])).toEqual([
    ["Read /repo/a.ts", { output: "Command exited with code 1.", isError: false }],
    ["Ran jest", { output: "3 pass", isError: false }],
    ["Failed eslint", { output: "Command exited with code 2.\n\nCommand output:\nerror", isError: true }],
    ["Failed to edit /repo/b.ts", { output: "No such folder", isError: true }],
  ])
})

test("keeps a subagent's background command running until agy says it finished", () => {
  const { read, state } = transcriptReader()
  const labels = (items: readonly ThreadItem[]) => items.flatMap((item) => (item.type === "tool" ? [item.label] : []))
  const started = (step: number, task: string) => result(step, `Created At: 2026-12-27T20:12:34+05:30\nTool is running as a background task with task id: ${task}\nTask Description: jest\nTask logs are available at: file:///brain/w/.system_generated/tasks/task-1.log`, { status: "RUNNING" })
  read(answer(1, [command("jest")]), started(2, "w/task-1"), answer(3, [command("vite")]), started(4, "w/task-2"), answer(5, [command("eslint")]))
  expect(labels(read(result(6, "clean")))).toEqual(["Running jest", "Running vite", "Ran eslint"])
  const done = read({ step_index: 7, type: "SYSTEM_MESSAGE", content: 'The following is a <SYSTEM_MESSAGE>\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T06:00:00Z sender=w/task-1 priority=MESSAGE_PRIORITY_HIGH content=Task id "w/task-1" finished with result:\nDuration: 6s\nCommand exited with code 1.\n\nCommand output:\n1 fail\r\n\nLog: file:///brain/w/.system_generated/tasks/task-1.log\n</SYSTEM_MESSAGE>' })
  expect(labels(done)).toEqual(["Failed jest", "Running vite", "Ran eslint"])
  expect(done[0]).toMatchObject({ result: { output: "Duration: 6s\nCommand exited with code 1.\n\nCommand output:\n1 fail", isError: true } })
  const cancelled = read(answer(8, [{ name: "manage_task" }]), result(9, 'Created At: 2026-12-06T11:24:12+05:30\nTask "w/task-2" cancelled.'))
  expect(labels(cancelled)).toEqual(["Failed jest", "Stopped vite", "Ran eslint", "manage_task"])
  expect(state.running).toEqual([])
})

test("shows only what the subagent wrote as its messages, and an error agy hit as an error", () => {
  const { read } = transcriptReader()
  const items = read(
    { step_index: 0, type: "SYSTEM_MESSAGE", content: "Count lines" }, answer(1, [command("wc")], "Counting."), result(2, "42 a.ts"),
    { step_index: 3, type: "USER_INPUT", content: "Go on" }, { step_index: 4, type: "CHECKPOINT", content: "Summary" },
    { step_index: 5, type: "ERROR_MESSAGE", status: "ERROR", error: "The model is overloaded" }, { step_index: 6, type: "ERROR_MESSAGE" }, answer(7, [], "42 lines."),
  )
  expect(items.map((item) => (item.type === "text" ? item.text : item.type === "error" ? item.message : item.type))).toEqual(["tool", "Counting.", "The model is overloaded", "42 lines."])
})

test("ends a step with no recorded result once the subagent goes on", () => {
  const { read } = transcriptReader()
  read(answer(1, [command("jest"), command("eslint")]), result(2, "3 pass"))
  expect(read(answer(3, [command("ls")])).flatMap((item) => (item.type === "tool" ? [item.label] : []))).toEqual(["Ran jest", "Ran eslint", "Running ls"])
})

test("tracks subagents even when subagents/ has more than 64 records or messages/ has more than 256 files", () => {
  const manyRoot = "0b1f8d3e-dddd-4a5b-8c7d-000000000001"
  for (let i = 0; i < 69; i++) child("SUBAGENT_STATE_KILLED", manyRoot)
  for (let i = 0; i < 260; i++) write(manyRoot, `messages/msg-${i}.json`, { id: `m-${i}`, sender: "system", priority: "MESSAGE_PRIORITY_LOW", content: "chatter" })
  const activeId = child("SUBAGENT_STATE_ALIVE", manyRoot)

  const snapshots = readChildren(manyRoot)
  expect(snapshots).toHaveLength(70)
  expect(childrenAtWork(manyRoot)).toBe(true)

  write(manyRoot, `messages/idle-${activeId}.json`, { id: `idle-${activeId}`, sender: "system", content: `Subagent ${activeId} has gone idle.`, sourceMetadata: { conversationId: activeId } })
  expect(readChildren(manyRoot)).toHaveLength(70)
  expect(childrenAtWork(manyRoot)).toBe(false)
})

test("readChildrenAsync and readChildTranscriptAsync match synchronous output across subagents, swarm workers, and transcripts", async () => {
  const root = "0b1f8d3e-eeee-4a5b-8c7d-000000000001"
  const doneChild = child(undefined, root)
  write(root, "messages/done.json", { id: "d1", sender: doneChild, timestamp: "2026-12-01T10:05:00Z", content: "Async summary\nMore" })
  const stoppedChild = child("SUBAGENT_STATE_KILLED", root)
  const worker = nextChild()
  write(root, "swarm/members.json", {
    members: {
      coordinator: { conversation_id: root, role: "coordinator" },
      "worker-1": { conversation_id: worker, role: "worker", phase: "RUNNING" },
    },
  })
  expect(await readChildrenAsync(root)).toEqual(readChildren(root))

  const line = JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon", tool_calls: [{ name: "read_file", args: { Path: '"/repo/b.ts"' } }], content: "Checked." })
  write(doneChild, "logs/transcript.jsonl", `${line}\n{"partial":`)
  const syncState = newTranscript()
  const asyncState = newTranscript()
  expect(await readChildTranscriptAsync(doneChild, asyncState)).toEqual(readChildTranscript(doneChild, syncState))
  expect(asyncState).toEqual(syncState)
  expect(await readChildTranscriptAsync(doneChild, asyncState)).toEqual({ items: [] })
  expect(await readChildTranscriptAsync("../escape", newTranscript())).toEqual({ items: [] })
})

test("sync firing while worked awaits a transcript queues instead of racing the same cursor", async () => {
  const childId = "0b1f8d3e-ffff-4a5b-8c7d-000000000001"
  const line1 = JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "First step." })
  const line2 = JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Second step." })
  write(childId, "logs/transcript.jsonl", `${line1}\n`)
  const events: ThreadEvent[] = []
  const gate = Promise.withResolvers<void>()
  let calls = 0, active = 0, maxActive = 0
  const subagents = new AntigravitySubagents(
    (e) => events.push(e),
    () => [{ id: childId, description: "Worker", status: "running" }],
    async (id, state) => {
      calls++
      active++
      maxActive = Math.max(maxActive, active)
      if (calls === 2) await gate.promise
      try {
        return await readChildTranscriptAsync(id, state)
      } finally {
        active--
      }
    },
    60_000,
  )
  // Seed the transcript state via initial sync.
  subagents.sync("root", 1)
  await until(() => calls === 1 && events.some((e) => e.kind === "subagent.items" && e.items.length === 1))

  // Append line2, start worked() which blocks on gate, and fire sync() while worked() is in flight.
  write(childId, "logs/transcript.jsonl", `${line1}\n${line2}\n`)
  const workedPromise = subagents.worked()
  await until(() => calls === 2)
  subagents.sync("root", 2)
  await Bun.sleep(15)
  expect(calls).toBe(2)

  gate.resolve()
  expect(await workedPromise).toBe(true)
  await until(() => calls === 3)
  expect(maxActive).toBe(1)

  const texts = events.flatMap((e) => (e.kind === "subagent.items" ? e.items.flatMap((i) => (i.type === "text" ? [i.text] : [])) : []))
  expect(texts).toEqual(["First step.", "Second step."])
  subagents.stopRunning()
})

test("treats non-ENOENT I/O errors in childrenOfAsync as unreadable so endMissing keeps live subagents and their later results", async () => {
  const root = "0b1f8d3e-1234-4a5b-8c7d-000000000001"
  const sub = child("SUBAGENT_STATE_ALIVE", root)
  const line1 = JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: '"echo ok"' } }] })
  const line2 = JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: "ok" })
  write(sub, "logs/transcript.jsonl", `${line1}\n`)
  const events: ThreadEvent[] = []
  let readFinished = 0
  const subagents = new AntigravitySubagents(
    (e) => events.push(e),
    async (id) => {
      try {
        return await readChildrenAsync(id)
      } finally {
        readFinished++
      }
    },
    readChildTranscriptAsync,
    60_000,
  )
  const subagentsDir = join(recordsOf(root)!, "subagents")
  try {
    subagents.sync(root, 1)
    await until(() => readFinished === 1 && subagents.running && events.some((e) => e.kind === "subagent.items" && e.items.length === 1))

    chmodSync(subagentsDir, 0o000)
    expect(await readChildrenAsync(root)).toBeUndefined()
    subagents.sync(root, 2)
    await until(() => readFinished === 2)
    await Bun.sleep(10)
    expect(subagents.running).toBe(true)
    expect(events.some((e) => e.kind === "subagent.meta" && e.subagent.status === "stopped")).toBe(false)

    chmodSync(subagentsDir, 0o755)
    write(sub, "logs/transcript.jsonl", `${line1}\n${line2}\n`)
    subagents.sync(root, 3)
    await until(() => events.some((e) => e.kind === "subagent.items" && e.items.some((i) => i.type === "tool" && i.result?.output === "ok")))
  } finally {
    chmodSync(subagentsDir, 0o755)
    subagents.stopRunning()
  }
})
