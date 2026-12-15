import { afterEach, expect, jest, test } from "bun:test"
import { AfterPrompt, CHILD_POLL_MS, REPLY_LIMIT_MS, SETTLE_MS, type BackgroundWork } from "./after-prompt"
import type { ToolCall } from "./protocol"

afterEach(() => {
  jest.useRealTimers()
})

test("wait skips childrenAtWork while replyOpen is true, checks outlivesPrompt once, and polls children after reply limit", () => {
  jest.useFakeTimers()
  let childrenChecks = 0
  let outlivesChecks = 0
  let childrenRunning = true
  const call: ToolCall = { toolCallId: "c1", title: "Run invoke_subagent", kind: "other", status: "completed" }
  const activeCmd: ToolCall = { toolCallId: "cmd1", title: "sleep", kind: "execute", status: "in_progress" }
  const work: BackgroundWork = {
    outlivesPrompt: () => {
      outlivesChecks++
      return false
    },
    endsReply: () => false,
    startsChildren: (found) => found.toolCallId === "c1",
    childrenAtWork: () => {
      childrenChecks++
      return childrenRunning
    },
  }
  const calls = new Map<string, ToolCall>([
    ["c1", call],
    ["cmd1", activeCmd],
  ])
  const after = new AfterPrompt(work, (id) => calls.get(id), () => "s1")
  after.take({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Run invoke_subagent", kind: "other", status: "completed" }, true)
  after.take({ sessionUpdate: "tool_call", toolCallId: "cmd1", title: "sleep", kind: "execute", status: "in_progress" }, true)

  let ended = 0
  const end = () => {
    ended++
  }

  after.wait(false, end)
  after.take({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } }, true)
  after.wait(false, end)
  after.take({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " world" } }, true)
  after.wait(false, end)

  expect(childrenChecks).toBe(0)
  expect(outlivesChecks).toBe(3)

  jest.advanceTimersByTime(REPLY_LIMIT_MS)
  expect(ended).toBe(0)
  expect(childrenChecks).toBe(1)

  childrenRunning = false
  jest.advanceTimersByTime(CHILD_POLL_MS)
  expect(ended).toBe(0)
  jest.advanceTimersByTime(SETTLE_MS)
  expect(ended).toBe(1)
})
