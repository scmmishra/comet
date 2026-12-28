import { expect, test } from "bun:test"
import type { McpEndpoint } from "../../engine/driver"
import { asksApproval, readRequest, runPolicy, threadPolicy, type CodexRequest } from "./requests"

const ELICITATION = "mcpServer/elicitation/request"
const TOOLS: McpEndpoint = { name: "comet", url: "http://127.0.0.1:9/mcp", authorization: "Bearer t", timeoutMs: 60_000, autoApprovedTools: ["list_agents"], instructions: "" }
const FORM = { type: "object", properties: { approve: { type: "boolean" } } }

const approval = (request: ReturnType<typeof readRequest>) => {
  if (!request || !("item" in request) || !asksApproval(request as CodexRequest)) throw new Error("expected a permission request")
  return request as Extract<CodexRequest, { item: { type: "permission" } }>
}

const elicit = (serverName: string, toolName: string | undefined, tools: McpEndpoint | undefined = TOOLS) =>
  readRequest(ELICITATION, { serverName, mode: "form", _meta: { tool_name: toolName, persist: "session" }, message: `Allow ${serverName} to run ${toolName}?`, requestedSchema: FORM }, "/repo", 1, () => undefined, false, tools)

test("auto-approves a Comet tool listed in autoApprovedTools", () => {
  expect(elicit("comet", "list_agents")).toEqual({ answer: { action: "accept", content: {}, _meta: null } })
})

test("a thread in plan mode, which Codex does not have, runs as strictly as Supervised", () => {
  expect([runPolicy("plan"), threadPolicy("plan")]).toEqual([runPolicy("default"), threadPolicy("default")])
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
  expect(request.interruptsOnCancel).toBe(true)
})

test("marks only permissions and elicitation requests as interrupting on cancel", () => {
  const perm = approval(readRequest("item/permissions/requestApproval", { itemId: "p1", permissions: { network: { enabled: true } } }, "/repo", 2, () => undefined, false))
  expect(perm.interruptsOnCancel).toBe(true)
  const cmd = approval(readRequest("item/commandExecution/requestApproval", { itemId: "c1", command: "ls" }, "/repo", 3, () => undefined, false))
  expect(cmd.interruptsOnCancel).toBeFalsy()
  const file = approval(readRequest("item/fileChange/requestApproval", { itemId: "f1" }, "/repo", 4, () => undefined, false))
  expect(file.interruptsOnCancel).toBeFalsy()
})
