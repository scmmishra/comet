import { expect, test } from "bun:test"
import { ENGINE_TOOLS } from "../index"
import { ToolRegistry } from "./registry"

test("registers engine tools, computes auto-approved names fail-closed, and falls back for unknown tools", () => {
  const registry = new ToolRegistry(ENGINE_TOOLS)

  expect(registry.serverName).toBe("comet")
  expect(registry.autoApprovedNames()).toEqual(["mcp_search", "mcp_describe", "load_skill", "move_to_worktree"])
  expect(registry.isAutoApproved("mcp_search")).toBe(true)
  expect(registry.isAutoApproved("mcp_describe")).toBe(true)
  expect(registry.isAutoApproved("load_skill")).toBe(true)
  expect(registry.isAutoApproved("move_to_worktree")).toBe(true)
  expect(registry.isAutoApproved("mcp_call")).toBe(false)
  expect(registry.isAutoApproved("mcp_read_resource")).toBe(false)
  expect(registry.isAutoApproved("unknown")).toBe(false)

  const summary = registry.summary("mcp_call", { server: "linear", tool: "list_issues" })
  expect(summary).toBe("linear/list_issues")
  expect(registry.label("mcp_call", summary!, false)).toBe("Calling linear/list_issues")
  expect(registry.label("load_skill", "review", true)).toBe("Loaded skill review")
  expect(registry.summary("move_to_worktree", { path: "/Users/me/.comet/worktrees/web/login" })).toBe("login")
  expect(registry.label("move_to_worktree", "login", false)).toBe("Moving to login")

  expect(registry.summary("search", {})).toBeUndefined()
  expect(registry.label("search", "login", true)).toBe("search login")
  expect(registry.visual("v1", "show", { parts: [{ type: "actions", options: ["Ok"] }] })).toBeUndefined()
})
