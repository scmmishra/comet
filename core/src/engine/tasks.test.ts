import { expect, test } from "bun:test"
import type { ThreadItem } from "@comet/protocol"
import { fakeAgent } from "../test-support"
import { startTask } from "./tasks"

test("accumulates text.delta and thought.delta into subagent items and final outcome", async () => {
  const fake = fakeAgent("antigravity")
  const seen: ThreadItem[] = []
  const task = startTask(
    fake.make({ coreVersion: "0", publish: () => {}, compactIdle: () => false, presenter: { serverName: "comet", visual: () => undefined, summary: () => undefined, label: (t, s) => s } }),
    "/repo",
    { settings: { agent: "antigravity", model: "default", permissionMode: "default" } },
    "Investigate",
    {
      item: (item) => seen.push(structuredClone(item)),
      request: () => {},
    },
  )
  const session = fake.sessions[0]!
  session.emit({ kind: "item", item: { type: "thinking", id: "th1", text: "First ", kind: "thought", label: "First" } })
  session.emit({ kind: "thought.delta", id: "th1", delta: "second line", label: "Heading" })
  session.emit({ kind: "thought.delta", id: "missing", delta: "ignored", label: "Nope" })

  session.emit({ kind: "item", item: { type: "text", id: "tx1", text: "Hello ", done: false } })
  session.emit({ kind: "text.delta", id: "tx1", delta: "world!" })
  session.emit({ kind: "text.delta", id: "th1", delta: "corrupt" })

  session.emit({ kind: "item", item: { type: "result", id: "r1", durationMs: 10, isError: false, stopped: true } })
  session.emit({ kind: "status", busy: false })
  const outcome = await task.done
  expect(outcome).toEqual({ status: "stopped", lastAnswer: "Hello world!" })
  expect(seen.findLast((item) => item.id === "th1")).toEqual({ type: "thinking", id: "th1", text: "First second line", kind: "thought", label: "Heading" })
  expect(seen.findLast((item) => item.id === "tx1")).toEqual({ type: "text", id: "tx1", text: "Hello world!", done: false })
  expect(seen.some((item) => item.id === "missing")).toBe(false)
})

test("accumulated streaming text serves as completed answer when result arrives", async () => {
  const fake = fakeAgent("antigravity")
  const task = startTask(
    fake.make({ coreVersion: "0", publish: () => {}, compactIdle: () => false, presenter: { serverName: "comet", visual: () => undefined, summary: () => undefined, label: (t, s) => s } }),
    "/repo",
    { settings: { agent: "antigravity", model: "default", permissionMode: "default" } },
    "Go",
    { request: () => {} },
  )
  const session = fake.sessions[0]!
  session.emit({ kind: "item", item: { type: "text", id: "tx1", text: "Part 1 ", done: false } })
  session.emit({ kind: "text.delta", id: "tx1", delta: "Part 2" })
  session.emit({ kind: "item", item: { type: "result", id: "r1", durationMs: 5, isError: false } })
  session.emit({ kind: "status", busy: false })
  expect(await task.done).toEqual({ status: "completed", answer: "Part 1 Part 2", stopReasons: [] })
})

test("resolves idle delegated task without owedTurn as soon as last background subagent ends", async () => {
  const fake = fakeAgent("codex")
  let resolved = false
  const task = startTask(
    fake.make({ coreVersion: "0", publish: () => {}, compactIdle: () => false, presenter: { serverName: "comet", visual: () => undefined, summary: () => undefined, label: (t, s) => s } }),
    "/repo",
    { settings: { agent: "codex", model: "default", permissionMode: "default" } },
    "Work in background",
    { request: () => {} },
  )
  void task.done.then(() => (resolved = true))
  const session = fake.sessions[0]!
  session.emit({
    kind: "subagent.meta",
    subagent: { id: "s1", description: "Helper", status: "running", background: true, startedAt: 1, toolUses: 0 },
  })
  session.emit({ kind: "item", item: { type: "text", id: "t1", text: "Subagent finished it.", done: true } })
  session.emit({ kind: "item", item: { type: "result", id: "r1", durationMs: 5, isError: false } })
  session.emit({ kind: "status", busy: false })
  await Bun.sleep(10)
  expect(resolved).toBe(false)

  session.emit({
    kind: "subagent.meta",
    subagent: { id: "s1", description: "Helper", status: "completed", background: true, startedAt: 1, endedAt: 20, toolUses: 0 },
  })
  expect(await task.done).toEqual({ status: "completed", answer: "Subagent finished it.", stopReasons: [] })

  let owedResolved = false
  const owedTask = startTask(
    fake.make({ coreVersion: "0", publish: () => {}, compactIdle: () => false, presenter: { serverName: "comet", visual: () => undefined, summary: () => undefined, label: (t, s) => s } }),
    "/repo",
    { settings: { agent: "claude", model: "default", permissionMode: "default" } },
    "Work then wake",
    { request: () => {} },
  )
  void owedTask.done.then(() => (owedResolved = true))
  const claudeSession = fake.sessions[1]!
  claudeSession.emit({ kind: "subagent.meta", subagent: { id: "s2", description: "Helper", status: "running", background: true, startedAt: 1, toolUses: 0 } })
  claudeSession.emit({ kind: "item", item: { type: "text", id: "t2", text: "Before wake", done: true } })
  claudeSession.finish()
  const settleOwed = claudeSession.oweTurn()
  claudeSession.emit({ kind: "subagent.meta", subagent: { id: "s2", description: "Helper", status: "completed", background: true, startedAt: 1, endedAt: 10, toolUses: 0 } })
  await Bun.sleep(10)
  expect(owedResolved).toBe(false)
  settleOwed()
  expect(await owedTask.done).toEqual({ status: "completed", answer: "Before wake", stopReasons: [] })
})

test("defers events emitted synchronously during driver.open() until session is assigned", async () => {
  const requests: { id: string; session: unknown }[] = []
  let sentPrompts = 0
  const eagerDriver = {
    open(_dir: string, emit: (event: any) => void) {
      let busy = false
      const session = {
        get busy() { return busy },
        send() { sentPrompts++; emit({ kind: "item", item: { type: "text", id: "tx-after", text: "Done", done: true } }); emit({ kind: "status", busy: false }) },
        interrupt: async () => {},
        forceStop: () => false,
        configure: async () => {},
        answerPermission: () => {},
        answerQuestion: () => {},
        close: () => {},
      }
      emit({ kind: "status", busy: true })
      emit({ kind: "item", item: { type: "thinking", id: "th0", text: "Boot", kind: "thought", label: "Boot" } })
      emit({ kind: "item", item: { type: "permission", id: "p0", requestId: "r0", tool: "Bash", kind: "command", detail: "ls", allowSession: false } })
      busy = true
      return session
    },
  }
  const seen: ThreadItem[] = []
  const task = startTask(eagerDriver, "/repo", { settings: { agent: "codex", model: "default", permissionMode: "default" } }, "Go", {
    item: (item) => seen.push(item),
    request: (item, sess) => requests.push({ id: item.id, session: sess }),
  })
  expect(sentPrompts).toBe(1)
  expect(seen.map((i) => i.id)).toEqual(["th0", "tx-after"])
  expect(requests).toEqual([{ id: "p0", session: task.session }])
  expect(await task.done).toEqual({ status: "completed", answer: "Done", stopReasons: [] })

  let fatalSent = 0
  const failDuringOpen = {
    open(_dir: string, emit: (event: any) => void) {
      emit({ kind: "item", item: { type: "error", id: "e0", message: "boom" } })
      return {
        get busy() { return false },
        send() { fatalSent++ },
        interrupt: async () => {},
        forceStop: () => false,
        configure: async () => {},
        answerPermission: () => {},
        answerQuestion: () => {},
        close: () => {},
      }
    },
  }
  const failedTask = startTask(failDuringOpen, "/repo", { settings: { agent: "codex", model: "default", permissionMode: "default" } }, "Go", { request: () => {} })
  expect(fatalSent).toBe(0)
  expect(await failedTask.done).toEqual({ status: "failed", error: "boom" })
})
