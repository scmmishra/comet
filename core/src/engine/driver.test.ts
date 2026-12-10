import { expect, test } from "bun:test"
import { cometToolPolicy } from "./driver"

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
