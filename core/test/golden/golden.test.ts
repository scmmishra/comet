import { describe, expect, test } from "bun:test"
import type { ThreadItem } from "@comet/protocol"
import { nonTransientItems, replayAntigravityGolden, replayClaudeGolden, replayCodexGolden, type ReplayResult } from "./replay"

function assertReplayInvariants(result: ReplayResult) {
  expect(result.busy).toBe(false)
  expect(result.patchedRows).toEqual(result.oracleRows)
  expect(nonTransientItems(result.mirroredItems)).toEqual(nonTransientItems(result.items))
  for (const item of result.items) {
    if (item.type === "text" || item.type === "user" || item.type === "notice") {
      expect(item.text.isWellFormed()).toBe(true)
    } else if (item.type === "thinking") {
      expect(item.label.isWellFormed()).toBe(true)
      if (item.text !== undefined) expect(item.text.isWellFormed()).toBe(true)
    }
  }
}

describe("Recorded Golden Wire Replays", () => {
  test("claude/streaming-and-tools preserves thinking, tool call/result, and final text", async () => {
    const res = await replayClaudeGolden("streaming-and-tools.jsonl")
    assertReplayInvariants(res)
    expect(res.items.map((i) => i.type)).toEqual(["user", "thinking", "text", "tool", "text", "result"])
    expect(res.items[1]).toMatchObject({ type: "thinking", label: "Checking files" })
    expect(res.items[2]).toMatchObject({ type: "text", text: "Hello world", done: true })
    expect(res.items[3]).toMatchObject({ type: "tool", name: "Bash", result: { output: "clean", isError: false } })
    expect(res.items[4]).toMatchObject({ type: "text", text: "All done.", done: true })
    expect(res.items[5]).toMatchObject({ type: "result", isError: false })
  })

  test("claude/synthetic-api-error drops synthetic reply text and fails the turn as error", async () => {
    const res = await replayClaudeGolden("synthetic-api-error.jsonl")
    assertReplayInvariants(res)
    expect(res.items.map((i) => i.type)).toEqual(["user", "error", "result"])
    expect(res.items.some((i) => i.type === "text")).toBe(false)
    expect(res.items[1]).toMatchObject({ type: "error", message: "Claude's API is overloaded. Try again shortly." })
    expect(res.items[2]).toMatchObject({ type: "result", isError: true })
  })

  test("claude/interrupted-and-stop-hook keeps stop hook warning notice and marks result stopped", async () => {
    const res = await replayClaudeGolden("interrupted-and-stop-hook.jsonl")
    assertReplayInvariants(res)
    expect(res.items.map((i) => i.type)).toEqual(["user", "notice", "text", "result"])
    expect(res.items[1]).toMatchObject({ type: "notice", text: "Stop says: fix the lint first", warning: true, stopsTurn: true })
    expect(res.items[2]).toMatchObject({ type: "text", text: "Fixing lint now.", done: true })
    expect(res.items[3]).toMatchObject({ type: "result", stopped: true, isError: false })
  })

  test("codex/streaming-and-tools reconstructs reasoning, command, file edit, and streamed answer", async () => {
    const res = await replayCodexGolden("streaming-and-tools.jsonl")
    assertReplayInvariants(res)
    expect(res.items.map((i) => i.type)).toEqual(["user", "thinking", "tool", "tool", "text", "result"])
    expect(res.items[1]).toMatchObject({ type: "thinking", text: "Plan the fix" })
    expect(res.items[2]).toMatchObject({ type: "tool", name: "Bash", result: { output: "nothing to commit", isError: false } })
    expect(res.items[3]).toMatchObject({ type: "tool", name: "Edit", file: "src/app.ts" })
    expect(res.items[4]).toMatchObject({ type: "text", text: "Done updating.", done: true })
    expect(res.items[5]).toMatchObject({ type: "result", isError: false })
  })

  test("codex/retry-and-abandoned-reply drops abandoned pre-retry stream and keeps recovery reply", async () => {
    const res = await replayCodexGolden("retry-and-abandoned-reply.jsonl")
    assertReplayInvariants(res)
    expect(res.events).toContainEqual({ kind: "items.remove", ids: ["msg-1"] })
    const texts = res.items.filter((i): i is Extract<ThreadItem, { type: "text" }> => i.type === "text")
    expect(texts).toHaveLength(1)
    expect(texts[0]).toMatchObject({ id: "msg-2", text: "Recovered answer.", done: true })
  })

  test("codex/auto-approval-denial annotates declined command with Auto-review rationale", async () => {
    const res = await replayCodexGolden("auto-approval-denial.jsonl")
    assertReplayInvariants(res)
    const tool = res.items.find((i): i is Extract<ThreadItem, { type: "tool" }> => i.type === "tool")
    expect(tool).toMatchObject({
      id: "exec-1",
      name: "Bash",
      result: {
        isError: true,
        output: "Auto-review denied this command: It deletes files outside the task.",
      },
    })
  })

  test("antigravity/streaming-and-tools captures thought, file read tool, and streamed chunks", async () => {
    const res = await replayAntigravityGolden("streaming-and-tools.jsonl")
    assertReplayInvariants(res)
    expect(res.items.map((i) => i.type)).toEqual(["user", "thinking", "tool", "text", "result"])
    expect(res.items[1]).toMatchObject({ type: "thinking", text: "Reading the file" })
    expect(res.items[2]).toMatchObject({ type: "tool", name: "Read", summary: "src/index.ts", label: "Read src/index.ts", result: { output: "export {}", isError: false } })
    expect(res.items[3]).toMatchObject({ type: "text", text: "Looked at src/index.ts.", done: true })
  })

  test("antigravity/self-started-background-reply holds turn across end_turn until background call and follow-up settle", async () => {
    const res = await replayAntigravityGolden("self-started-background-reply.jsonl")
    assertReplayInvariants(res)
    expect(res.items.map((i) => i.type)).toEqual(["user", "tool", "text", "text", "result"])
    expect(res.items[1]).toMatchObject({ type: "tool", name: "Bash", result: { output: "DONE", isError: false } })
    expect(res.items[2]).toMatchObject({ type: "text", text: "Started background check.", done: true })
    expect(res.items[3]).toMatchObject({ type: "text", text: "Background check passed.", done: true })
    expect(res.items[4]).toMatchObject({ type: "result", isError: false })
  })

  test("antigravity/api-error-masked-as-reply drops masked reply text and reports explicit error", async () => {
    const res = await replayAntigravityGolden("api-error-masked-as-reply.jsonl")
    assertReplayInvariants(res)
    expect(res.items.map((i) => i.type)).toEqual(["user", "error", "result"])
    expect(res.items.some((i) => i.type === "text")).toBe(false)
    expect(res.items[1]).toMatchObject({ type: "error", message: "Antigravity quota exceeded." })
    expect(res.items[2]).toMatchObject({ type: "result", isError: true })
  })
})
