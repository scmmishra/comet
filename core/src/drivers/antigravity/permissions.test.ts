import { expect, test } from "bun:test"
import { CANCELLED, permissionItem, permissionResponse, questionItem, questionResponse } from "./permissions"
import type { PermissionRequest } from "./protocol"
import { acpToolReader } from "./tools"

const request: PermissionRequest = {
  sessionId: "s1",
  toolCall: { toolCallId: "t1", title: "Run npm test", kind: "execute", rawInput: { command: "npm test" } },
  options: [
    { optionId: "once", name: "Allow", kind: "allow_once" },
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    { optionId: "no", name: "Reject", kind: "reject_once" },
  ],
}

test("shows a command's request with the command, and offers the session when the agent does", () => {
  expect(permissionItem(request, acpToolReader)).toEqual({ type: "permission", id: "permission:t1", requestId: "t1", tool: "Run npm test", kind: "command", detail: "npm test", allowSession: true })
  const edit = permissionItem({ ...request, toolCall: { toolCallId: "t2", title: "Edit", kind: "move", locations: [{ path: "/repo/a.ts" }] }, options: request.options.slice(0, 1) }, acpToolReader)
  expect(edit).toMatchObject({ kind: "file-change", detail: "/repo/a.ts", allowSession: false })
})

test("names a request with no title or command by what it can, and still shows it", () => {
  const untitled = { ...request, toolCall: { toolCallId: "t3", kind: "fetch" as const } }
  expect(permissionItem(untitled, acpToolReader)).toMatchObject({ tool: "Run a tool", kind: "permission", detail: "Run a tool" })
  const noPlace = { ...request, toolCall: { toolCallId: "t4", title: "Edit", kind: "edit" as const, locations: [] } }
  expect(permissionItem(noPlace, acpToolReader)).toMatchObject({ tool: "Edit", kind: "file-change", detail: "Edit" })
})

test("answers with the option of each answer's kind", () => {
  const picked = (answer: Parameters<typeof permissionResponse>[1]) => permissionResponse(request, answer)
  expect(picked("allow")).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
  expect(picked("allow-session")).toEqual({ outcome: { outcome: "selected", optionId: "always" } })
  expect(picked("decline")).toEqual({ outcome: { outcome: "selected", optionId: "no" } })
  expect(picked("cancel")).toEqual(CANCELLED)
  expect(permissionResponse({ ...request, options: request.options.slice(0, 1) }, "allow-session")).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
})

test("asks a question with the request's options, and answers with the one chosen by its label", () => {
  const asked: PermissionRequest = {
    sessionId: "s1",
    toolCall: { toolCallId: "interaction_1", title: "Which database?" },
    options: [
      { optionId: "a", name: "Postgres", kind: "allow_once" },
      { optionId: "b", name: "SQLite", kind: "allow_once" },
    ],
  }
  expect(questionItem(asked)).toEqual({
    type: "question",
    id: "question:interaction_1",
    requestId: "interaction_1",
    questions: [{ header: "Question", question: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }], multiSelect: false }],
  })
  expect(questionResponse(asked, { "Which database?": "SQLite" })).toEqual({ outcome: { outcome: "selected", optionId: "b" } })
  expect(questionResponse(asked, undefined)).toEqual(CANCELLED)
})

test("asks a question with no title as a choice, and answers by that text", () => {
  const asked: PermissionRequest = { sessionId: "s1", toolCall: { toolCallId: "interaction_2" }, options: [{ optionId: "a", name: "Yes", kind: "allow_once" }] }
  expect(questionItem(asked).questions[0]?.question).toBe("Choose an option.")
  expect(questionResponse(asked, { "Choose an option.": "Yes" })).toEqual({ outcome: { outcome: "selected", optionId: "a" } })
})

test("never offers or selects allow_always for multiplexed MCP tools, and shows target detail", () => {
  const callReq: PermissionRequest = {
    sessionId: "s1",
    toolCall: { toolCallId: "mcp-1a", title: "Run mcp_comet_mcp_call", kind: "other", rawInput: { server: "linear", tool: "create_issue", arguments: { title: "Bug" } } },
    options: request.options,
  }
  expect(permissionItem(callReq, acpToolReader)).toMatchObject({ allowSession: false, detail: 'linear/create_issue: {"title":"Bug"}' })
  expect(permissionResponse(callReq, "allow-session")).toEqual({ outcome: { outcome: "selected", optionId: "once" } })

  const readReq: PermissionRequest = {
    sessionId: "s1",
    toolCall: { toolCallId: "mcp-1b", title: "Run mcp_comet_mcp_read_resource", kind: "other", rawInput: { server: "docs", uri: "docs://guide" } },
    options: request.options,
  }
  expect(permissionItem(readReq, acpToolReader)).toMatchObject({ allowSession: false, detail: "docs docs://guide" })
  expect(permissionResponse(readReq, "allow-session")).toEqual({ outcome: { outcome: "selected", optionId: "once" } })

  // Non-Comet MCP server keeps its own title as detail.
  const otherMcp: PermissionRequest = {
    sessionId: "s1",
    toolCall: { toolCallId: "mcp-1c", title: "Run mcp_other_mcp_call", kind: "other", rawInput: { server: "docs" } },
    options: request.options,
  }
  expect(permissionItem(otherMcp, acpToolReader)).toMatchObject({ allowSession: true, detail: "Run mcp_other_mcp_call" })

  const customReq: PermissionRequest = {
    sessionId: "s1",
    toolCall: { toolCallId: "mcp-2", title: "Run mcp_custom_mcp_call", kind: "other", rawInput: { server: "figma", tool: "get_file" } },
    options: request.options,
  }
  expect(permissionItem(customReq, acpToolReader, "custom")).toMatchObject({ allowSession: false, detail: "figma/get_file: {}" })
  expect(permissionResponse(customReq, "allow-session", "custom")).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
})

test("never offers or selects allow_always for a Comet tool that is not auto-approved, and keeps it for other tools", () => {
  const tools = { name: "comet", autoApprovedTools: ["list_agents"] }
  const call = (title: string): PermissionRequest => ({ sessionId: "s1", toolCall: { toolCallId: "mcp-3", title, kind: "other" }, options: request.options })
  for (const title of ["Run mcp_comet_future_tool", "Run mcp_comet_"]) {
    expect(permissionItem(call(title), acpToolReader, tools).allowSession).toBe(false)
    expect(permissionResponse(call(title), "allow-session", tools)).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
  }
  for (const title of ["Run mcp_comet_list_agents", "Run mcp_github_create_issue", "Run npm test"]) {
    expect(permissionItem(call(title), acpToolReader, tools).allowSession).toBe(true)
    expect(permissionResponse(call(title), "allow-session", tools)).toEqual({ outcome: { outcome: "selected", optionId: "always" } })
  }
})
