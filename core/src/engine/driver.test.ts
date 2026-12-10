import { expect, test } from "bun:test"
import { cometToolDetail, cometToolPolicy } from "./driver"

const tools = { autoApprovedTools: ["list_agents", "mcp_search"] }

test("auto-approves only a tool listed in autoApprovedTools", () => {
  expect(cometToolPolicy(tools, "list_agents")).toBe("auto-approve")
  expect(cometToolPolicy(tools, "mcp_search")).toBe("auto-approve")
})

test("prompts for an unlisted, missing or empty tool name, or with no tools", () => {
  expect(cometToolPolicy(tools, "mcp_call")).toBe("prompt-once")
  expect(cometToolPolicy(tools, "future_tool")).toBe("prompt-once")
  expect(cometToolPolicy(tools, undefined)).toBe("prompt-once")
  expect(cometToolPolicy(tools, "")).toBe("prompt-once")
  expect(cometToolPolicy(undefined, "list_agents")).toBe("prompt-once")
})

test("formats multiplexed Comet MCP permission details consistently with truncation", () => {
  expect(cometToolDetail("mcp_call", { server: "github", tool: "list_issues", arguments: { state: "open" } })).toBe('github/list_issues: {"state":"open"}')
  expect(cometToolDetail("mcp_call", { server: "github", tool: "ping" })).toBe("github/ping: {}")
  const longArgs = cometToolDetail("mcp_call", { server: "s", tool: "t", arguments: { v: "x".repeat(500) } }, 40)!
  expect(longArgs.length).toBe(40)
  expect(longArgs.endsWith("...")).toBe(true)

  expect(cometToolDetail("mcp_read_resource", { server: "docs", uri: "docs://intro" })).toBe("docs docs://intro")
  expect(cometToolDetail("mcp_read_resource", { server: "docs" })).toBe("docs")
  const longUri = cometToolDetail("mcp_read_resource", { server: "docs", uri: `docs://${"a".repeat(100)}` }, 30)!
  expect(longUri.length).toBe(30)
  expect(longUri.endsWith("...")).toBe(true)

  expect(cometToolDetail("mcp_call", { server: "github" })).toBeUndefined()
  expect(cometToolDetail("mcp_read_resource", null)).toBeUndefined()
  expect(cometToolDetail("list_agents", { server: "x", tool: "y" })).toBeUndefined()
  expect(cometToolDetail(undefined, { server: "x", tool: "y" })).toBeUndefined()
})
