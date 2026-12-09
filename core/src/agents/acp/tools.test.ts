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
