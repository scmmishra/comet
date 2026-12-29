import { expect, test } from "bun:test"
import { DELEGATE_TOOLS } from "../delegate/tools"
import { ENGINE_TOOLS } from "../engine"
import { ToolRegistry } from "../engine/mcp/registry"
import { SHOW } from "../visuals/show"
import { NOTIFY_USER } from "./notify"
import { OPEN_DIFF, OPEN_FILE } from "./view-pane"

const presenter = () => new ToolRegistry([...ENGINE_TOOLS, ...DELEGATE_TOOLS, SHOW, OPEN_FILE, OPEN_DIFF, NOTIFY_USER])

test("marks the 15 safe Comet built-in tools auto-approved while gating external MCP execution", () => {
  const registry = presenter()
  expect(registry.autoApprovedNames()).toEqual([
    "mcp_search",
    "mcp_describe",
    "move_to_worktree",
    "list_agents",
    "delegate",
    "task_status",
    "task_wait",
    "task_send",
    "task_read",
    "task_answer",
    "task_cancel",
    "show",
    "open_file",
    "open_diff",
    "notify_user",
  ])
  expect(registry.isAutoApproved("mcp_call")).toBe(false)
  expect(registry.isAutoApproved("mcp_read_resource")).toBe(false)
})

test("sums a handed task by its agent and its title, else the task's first line", () => {
  const registry = presenter()
  expect(registry.summary("delegate", { agent: "codex", task: "Review the login form.\nReport the bugs." })).toBe("codex: Review the login form.")
  expect(registry.summary("delegate", { agent: "codex", task: "Long task", title: "Review login" })).toBe("codex: Review login")
  expect(registry.summary("delegate", { task: "Look" })).toBe("a subagent: Look")
  expect(registry.summary("list_agents", {})).toBe("")
  expect(registry.summary("search", {})).toBeUndefined()
  expect(registry.label("search", "login", true)).toBe("search login")
  expect(registry.label("delegate", "codex: Review login", false)).toBe("Handing a task to codex: Review login")
  expect(registry.label("list_agents", "", true)).toBe("Listed the agents")
  expect(registry.summary("move_to_worktree", { path: "/Users/me/.comet/worktrees/web/login" })).toBe("login")
  expect(registry.label("move_to_worktree", "login", false)).toBe("Moving to login")
})

test("says what a task tool does", () => {
  const registry = presenter()
  const step = (tool: string, input: object) => [false, true].map((done) => registry.label(tool, registry.summary(tool, input)!, done))
  expect(step("task_status", {})).toEqual(["Checking the tasks", "Checked the tasks"])
  expect(step("task_status", { task: "thr_1" })).toEqual(["Checking a task", "Checked a task"])
  expect(step("task_wait", { task: "thr_1" })).toEqual(["Waiting for a task", "Waited for a task"])
  expect(step("task_send", { task: "thr_1", message: "Skip the tests.\nShip it." })).toEqual(["Messaging a task: Skip the tests.", "Messaged a task: Skip the tests."])
  expect(step("task_read", { task: "thr_1" })).toEqual(["Reading a task", "Read a task"])
  expect(step("task_answer", { task: "thr_1" })).toEqual(["Answering a task's question", "Answered a task's question"])
  expect(step("task_cancel", { task: "thr_1" })).toEqual(["Stopping a task", "Stopped a task"])
  expect(step("task_cancel", { task: "thr_1", reason: "Wrong branch." })[1]).toBe("Stopped a task: Wrong branch.")
})

test("names the file an agent opens, and the diff", () => {
  const registry = presenter()
  expect(registry.summary("open_file", { path: "/work/app/src/login.ts", line: 42 })).toBe("login.ts:42")
  expect(registry.label("open_file", "login.ts:42", true)).toBe("Opened login.ts:42")
  expect(registry.summary("open_diff", { path: "src/login.ts" })).toBe("login.ts")
  expect(registry.label("open_diff", "login.ts", false)).toBe("Opening the diff of login.ts")
  expect(registry.label("open_diff", registry.summary("open_diff", {})!, true)).toBe("Opened Review")
})

test("says what a call opens, so a client that was away can still open it", () => {
  const { opened } = presenter()
  expect(opened("open_file", { path: " src/login.ts ", line: 42 })).toEqual({ kind: "file", path: "src/login.ts", line: 42 })
  expect(opened("open_file", { path: "src/login.ts", line: 0 })).toEqual({ kind: "file", path: "src/login.ts" })
  expect(opened("open_file", { path: " " })).toBeUndefined()
  expect(opened("open_diff", {})).toEqual({ kind: "review", scope: "git" })
  expect(opened("open_diff", { scope: "turn", path: "src/login.ts" })).toEqual({ kind: "review", scope: "turn", path: "src/login.ts" })
  expect(opened("open_diff", { scope: "all" })).toBeUndefined()
  expect(opened("delegate", { agent: "codex", task: "Look" })).toBeUndefined()
  expect(opened("search", {})).toBeUndefined()
})

test("renders show calls as visual items and rejects malformed visuals", () => {
  const registry = presenter()
  expect(
    registry.visual("v1", "show", {
      title: "Metrics",
      parts: [{ type: "actions", options: ["Continue"] }],
    }),
  ).toEqual({
    type: "visual",
    id: "v1",
    title: "Metrics",
    parts: [{ type: "actions", options: ["Continue"] }],
  })

  expect(registry.visual("v2", "show", { parts: [] })).toBeUndefined()
  expect(registry.visual("v3", "delegate", { agent: "codex" })).toBeUndefined()
})
