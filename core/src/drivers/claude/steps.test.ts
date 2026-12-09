import { expect, test } from "bun:test"
import { cometToolPresenter } from "../../engine/comet-items"
import { toolStep } from "./steps"

const label = (name: string, summary: string, extra: { file?: string; result?: { output: string; isError: boolean; stopped?: boolean } } = { result: { output: "", isError: false } }) =>
  toolStep({ type: "tool", id: `${name}:${summary}`, name, summary, ...extra }, cometToolPresenter).label

test("labels each of Claude Code's tools by what it did", () => {
  expect(label("Read", "core/src/main.ts")).toBe("Read core/src/main.ts")
  expect(label("Edit", "x", { file: "app/a.ts" })).toBe("Edited app/a.ts")
  expect(label("Write", "x", { file: "app/a.ts", result: { output: "denied", isError: true } })).toBe("Failed to write app/a.ts")
  expect(label("MultiEdit", "x", { file: "app/a.ts", result: { output: "", isError: true, stopped: true } })).toBe("Stopped editing app/a.ts")
  expect(label("Grep", "a\n  b")).toBe("Searched a b")
  expect(label("Bash", "npm test")).toBe("Ran npm")
  expect(label("Bash", "npm test", {})).toBe("Running npm")
})

test("sorts Claude Code's tools into the kinds a group counts", () => {
  const kind = (name: string) => toolStep({ type: "tool", id: name, name, summary: "x" }).kind
  expect(["Read", "Bash", "Edit", "Grep", "WebFetch", "mcp__github__search"].map(kind)).toEqual(["read", "command", "edit", "search", "web", "other"])
})

test("labels a question, a call of Comet's own tool, and another MCP tool", () => {
  expect(label("AskUserQuestion", "Which branch?", {})).toBe("Asking a question")
  expect(label("AskUserQuestion", "Which branch?")).toBe("Asked a question")
  expect(label("mcp__comet__list_agents", "", {})).toBe("Listing the agents")
  expect(label("mcp__comet__list_agents", "")).toBe("Listed the agents")
  expect(label("mcp__github__search", "issues")).toBe("mcp__github__search issues")
})

test("drops the diff of an edit that failed, which Claude Code never applied", () => {
  const edits = [{ before: "a", after: "b" }]
  const step = (result: { output: string; isError: boolean }) => toolStep({ type: "tool", id: "e", name: "Edit", summary: "a.ts", file: "a.ts", edits, result })
  expect(step({ output: "", isError: false })).toMatchObject({ edits })
  expect(step({ output: "String to replace not found", isError: true })).not.toHaveProperty("edits")
})
