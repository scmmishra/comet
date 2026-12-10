import { expect, test } from "bun:test"
import type { McpEndpoint } from "../../engine/driver"
import { asksApproval, readRequest, type CodexRequest } from "./requests"

const ELICITATION = "mcpServer/elicitation/request"
const TOOLS: McpEndpoint = { name: "comet", url: "http://127.0.0.1:9/mcp", authorization: "Bearer t", timeoutMs: 60_000, autoApprovedTools: ["list_agents"], instructions: "" }
const FORM = { type: "object", properties: { approve: { type: "boolean" } } }

/** The request the user is asked to approve. Fails when Comet answered it itself. */
const approval = (request: ReturnType<typeof readRequest>) => {
  if (!request || !("item" in request) || !asksApproval(request as CodexRequest)) throw new Error("expected a permission request")
  return request as Extract<CodexRequest, { item: { type: "permission" } }>
}

const elicit = (serverName: string, toolName: string | undefined, tools: McpEndpoint | undefined = TOOLS) =>
  readRequest(ELICITATION, { serverName, mode: "form", _meta: { tool_name: toolName, persist: "session" }, message: `Allow ${serverName} to run ${toolName}?`, requestedSchema: FORM }, "/repo", 1, () => undefined, false, tools)

test("auto-approves a Comet tool listed in autoApprovedTools", () => {
  expect(elicit("comet", "list_agents")).toEqual({ answer: { action: "accept", content: {}, _meta: null } })
})

test("asks once, with no session approval, for every other Comet tool", () => {
  for (const toolName of ["mcp_call", "mcp_read_resource", "future_tool", undefined]) {
    const request = approval(elicit("comet", toolName))
    expect(request.item.allowSession).toBe(false)
    expect(request.reply("allow-session")).toEqual(request.reply("allow"))
  }
})

test("keeps session approval for another MCP server's tools", () => {
  const request = approval(elicit("github", "mcp_call"))
  expect(request.item.allowSession).toBe(true)
  expect(request.reply("allow-session")).toEqual({ action: "accept", content: {}, _meta: { persist: "session" } })
})
