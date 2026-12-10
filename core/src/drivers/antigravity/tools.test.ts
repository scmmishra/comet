import { expect, test } from "bun:test"
import { unfinishedResult } from "../../engine/steps"
import { acpToolReader, toolItem } from "./tools"

test("shows an edit its turn stopped as stopped, not failed, with the diff it may have applied", () => {
  // A stop ends each open call as failed, and its result says the user stopped it.
  const call = { toolCallId: "e1", title: "Edit main.ts", kind: "edit" as const, status: "failed" as const, locations: [{ path: "/repo/src/main.ts" }], content: [{ type: "diff" as const, path: "/repo/src/main.ts", oldText: "a", newText: "b" }] }
  expect(toolItem("/repo", call, acpToolReader, unfinishedResult("stopped"))).toMatchObject({ label: "Stopped editing src/main.ts", edits: [{ before: "a", after: "b" }], result: { stopped: true } })
  expect(toolItem("/repo", call, acpToolReader, unfinishedResult("failed"))).toMatchObject({ label: "Failed to edit src/main.ts" })
})

test("shows a call under the title its agent's reader gives it, else under the agent's own", () => {
  const reader = { ...acpToolReader, title: (call: { title?: string | null }) => (call.title === "Run invoke_subagent" ? "Started a subagent" : undefined) }
  expect(toolItem("/repo", { toolCallId: "s1", title: "Run invoke_subagent", kind: "other" }, reader)).toMatchObject({ name: "Started a subagent", label: "Started a subagent" })
  expect(toolItem("/repo", { toolCallId: "s2", title: "Run view_file", kind: "other" }, reader)).toMatchObject({ label: "Run view_file" })
})

test("caps fallback tool titles at 200 chars while keeping real paths and Bash commands intact", () => {
  const exact = "x".repeat(200)
  expect(toolItem("/repo", { toolCallId: "e0", title: exact, kind: "other" }, acpToolReader)).toMatchObject({ summary: exact })

  const longTitle = "q".repeat(220)
  const capped = `${"q".repeat(199)}…`
  expect(toolItem("/repo", { toolCallId: "e1", title: longTitle, kind: "other" }, acpToolReader)).toMatchObject({ summary: capped, label: capped })
  expect(toolItem("/repo", { toolCallId: "e2", title: longTitle, kind: "search" }, acpToolReader)).toMatchObject({ summary: capped, label: `Searched ${capped}` })
  expect(toolItem("/repo", { toolCallId: "e3", title: longTitle, kind: "fetch" }, acpToolReader)).toMatchObject({ summary: capped, label: `Fetched ${capped}` })
  expect(toolItem("/repo", { toolCallId: "e4", title: longTitle, kind: "read" }, acpToolReader)).toMatchObject({ summary: capped, label: `Read ${capped}` })

  // Real paths and Bash commands must not be truncated by fallback title capping.
  const longPath = `${"dir/".repeat(60)}file.ts`
  expect(toolItem("/repo", { toolCallId: "p1", title: longTitle, kind: "read", locations: [{ path: `/repo/${longPath}` }] }, acpToolReader)).toMatchObject({ summary: longPath })
  const longCmd = `echo ${"a".repeat(250)}`
  expect(toolItem("/repo", { toolCallId: "b1", title: longTitle, kind: "execute", rawInput: { command: longCmd } }, acpToolReader)).toMatchObject({ summary: longCmd })
})
