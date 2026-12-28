import { expect, test } from "bun:test"
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { PermissionMode } from "@comet/protocol"
import { tempFolder, useTempHome } from "../../test-support"
import type { DriverReading } from "../../engine/driver"
import { RpcError } from "../../platform/json-rpc"
import type { PermissionRequest, ToolCall } from "./protocol"
import { FAKE_OPTIONS } from "./test-agent"
import { antigravityHooks } from "./session"
import { INSTALL_PROBLEM, SIGN_IN_PROBLEM } from "./runtime"
import { brainFolder, modelsPath } from "./home"
import { ModelCache } from "./models"

useTempHome()

const published: DriverReading[] = []
let cleared = 0
const hooks = antigravityHooks({ coreVersion: "0.0.0", presenter: { serverName: "comet", visual: () => undefined, opened: () => undefined, summary: () => undefined, label: (t, s) => `${t} ${s}`.trim() }, publish: (reading) => published.push(reading), compactIdle: () => false }, new ModelCache(modelsPath), { clear: () => void cleared++ })
const TOOLS = { name: "comet", url: "http://127.0.0.1:9/mcp", authorization: "Bearer t", timeoutMs: 60_000, autoApprovedTools: ["list_agents", "delegate", "show", "move_to_worktree", "open_file", "open_diff", "mcp_search", "mcp_describe"], instructions: "" }

test("names itself Comet, and runs each of Comet's modes the CLI has, asking in the one it lacks", () => {
  expect(hooks.connect).toEqual({ clientInfo: { name: "comet", version: expect.any(String) }, authMethod: "oauth-personal" })
  const modes: PermissionMode[] = ["default", "acceptEdits", "auto", "bypassPermissions"]
  expect(modes.map((mode) => hooks.modeId(mode))).toEqual(["default", "accept-edits", "auto", "default"])
})

test("runs a tab set to Auto in agy's default mode once a session listed no auto mode", () => {
  hooks.learnModes?.(["default", "accept-edits"])
  expect(hooks.modeId("auto")).toBe("default")
  expect(hooks.modeId("acceptEdits")).toBe("accept-edits")
  expect(published.at(-1)?.models?.[0]?.permissionModes).toEqual(["default", "acceptEdits"])
  hooks.learnModes?.(["default", "accept-edits", "auto"])
  expect(hooks.modeId("auto")).toBe("auto")
})

test("adds Comet's instructions to agy's system prompt only when its initialize says it takes them", () => {
  const advertised = { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } }
  expect(hooks.instructionsMeta?.(advertised, "Use Comet's tools.")).toEqual({ antigravity: { systemPrompt: { append: "Use Comet's tools." } } })
  expect(hooks.instructionsMeta?.({ agentCapabilities: { _meta: { antigravity: { systemPrompt: {} } } } }, "x")).toBeUndefined()
  expect(hooks.instructionsMeta?.({ agentCapabilities: {} }, "x")).toBeUndefined()
  expect(hooks.instructionsMeta?.({}, "x")).toBeUndefined()
})

test("a prompt may be silent for 15 minutes", () => {
  expect(hooks.silence).toMatchObject({ limitMs: 15 * 60_000 })
})

test("knows a session is gone by the agent's exact answer, for that session", () => {
  const gone = (message: string, code: number) => hooks.sessionGone?.(new RpcError(message, code), "s1")
  expect(gone("Session not found: s1", -32002)).toBe(true)
  expect(gone("Session not found: s10", -32002)).toBe(false)
  expect(gone("Session not found: s1", -32603)).toBe(false)
  expect(gone("Failed to read session s1; retry, or load it with session/load", -32603)).toBe(false)
  expect(hooks.sessionGone?.(new RpcError("Session not found: s1", -32002, "No such file."), "s1")).toBe(true)
})

test("reads a permission request whose call id marks an interaction as a question", () => {
  const request = (toolCallId: string): PermissionRequest => ({ sessionId: "s1", toolCall: { toolCallId }, options: [] })
  expect(hooks.isQuestion?.(request("interaction_1"))).toBe(true)
  expect(hooks.isQuestion?.(request("t1"))).toBe(false)
})

test("asks the questions of agy's forms", () => {
  const form = { sessionId: "s1", mode: "form", message: "1 question", requestedSchema: { properties: { q1: { type: "string", title: "Which?", enum: ["A", "B"] } } } }
  expect(hooks.readForm?.(form)?.questions).toEqual([{ header: "Question 1", question: "Which?", options: [{ label: "A" }, { label: "B" }], multiSelect: false }])
})

test("allows a permission request for Comet's own tools by the server it names, and in Auto for every one of them", () => {
  const request = (toolCall: Omit<ToolCall, "toolCallId">): PermissionRequest => ({ sessionId: "s1", toolCall: { toolCallId: "call_1", ...toolCall }, options: [] })
  const allows = (toolCall: Omit<ToolCall, "toolCallId">, mode: PermissionMode = "default") => hooks.allowsCometTool?.(request(toolCall), mode, TOOLS)
  expect(allows({ title: "Run mcp_comet_delegate", kind: "other", rawInput: { toolSummary: "Delegate", agent: "codex" } })).toBe(true)
  expect(allows({ title: "Run mcp_comet_list_agents?", kind: "other" })).toBe(true)
  expect(allows({ title: "MCP Tool list_agents", kind: "execute", rawInput: { ServerName: "comet", ToolName: "list_agents", Arguments: {} } })).toBe(true)
  expect(allows({ title: "MCP Tool mcp_call", kind: "execute", rawInput: { ServerName: "comet", ToolName: "mcp_call", Arguments: {} } })).toBe(false)
  expect(allows({ title: "MCP Tool mcp_call", kind: "execute", rawInput: { ServerName: "comet", ToolName: "mcp_call", Arguments: {} } }, "auto")).toBe(true)
  expect(allows({ title: "Run mcp_github_create_issue", kind: "other" }, "auto")).toBe(false)
  expect(allows({ title: "Running delegate", kind: "other" }, "auto")).toBe(false)
  expect(allows({ title: "Run mcp_comet_delegate", kind: "execute" }, "auto")).toBe(false)
  expect(allows({ title: "Run mcp_comet_delegate", rawInput: { CommandLine: "Run mcp_comet_delegate" } }, "auto")).toBe(false)
  expect(hooks.allowsCometTool?.(request({ title: "Run mcp_comet_delegate", kind: "other" }), "auto", undefined)).toBe(false)
})

test("holds a turn for a command or a scheduled wake that runs past the prompt, but not for a daemon, which only keeps agy", () => {
  const background = hooks.background!
  const command = (rawInput: unknown): ToolCall => ({ toolCallId: "t1", kind: "execute", title: "sleep 20", status: "in_progress", rawInput })
  expect(background.outlivesPrompt(command({ CommandLine: "sleep 20", IsDaemon: false }))).toBe(true)
  expect(background.outlivesPrompt(command({ CommandLine: "sleep 20" }))).toBe(true)
  expect(background.outlivesPrompt(command(undefined))).toBe(true)
  expect(background.outlivesPrompt(command(null))).toBe(true)
  expect(background.outlivesPrompt(command({ CommandLine: "python3 -m http.server", IsDaemon: true }))).toBe(false)
  expect(background.outlivesPrompt({ toolCallId: "t2", kind: "other", title: "Run schedule", rawInput: { DurationSeconds: 20 } })).toBe(true)
  expect(background.outlivesPrompt({ toolCallId: "t3", kind: "read", title: "Read a.ts" })).toBe(false)
  expect(background.runsOn?.(command({ CommandLine: "python3 -m http.server", IsDaemon: true }))).toBe(true)
  expect(background.runsOn?.({ toolCallId: "t3", kind: "read", title: "Read a.ts" })).toBe(false)
  expect(background.endsReply({ sessionUpdate: "usage_update", used: 1, size: 2 })).toBe(true)
  expect(background.endsReply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DONE" } })).toBe(false)
})

test("waits for a wake agy has queued in the session's inbox", () => {
  const id = "00000000-0000-0000-0000-000000000001"
  expect(hooks.background!.pendingReply?.(id)).toBe(false)
  const inbox = join(brainFolder(id), ".system_generated", "messages")
  mkdirSync(inbox, { recursive: true })
  writeFileSync(join(inbox, "m1.json"), JSON.stringify({ id: "m1", priority: "MESSAGE_PRIORITY_HIGH" }))
  expect(hooks.background!.pendingReply?.(id)).toBe(true)
})

test("names agy's subagent calls in the thread", () => {
  expect(hooks.tools.title?.({ toolCallId: "t1", title: "Run invoke_subagent", kind: "other", rawInput: { Role: "Researcher" } })).toBe("Started a subagent: Researcher")
})

test("holds a turn while subagents agy started in it still work", () => {
  const background = hooks.background!
  expect(background.startsChildren?.({ toolCallId: "t1", title: "Run invoke_subagent", kind: "other", status: "completed" })).toBe(true)
  const id = "00000000-0000-0000-0000-000000000002"
  expect(background.childrenAtWork?.(id)).toBe(false)
  const child = "00000000-0000-0000-0000-000000000003"
  const subagents = join(brainFolder(id), ".system_generated", "subagents")
  mkdirSync(subagents, { recursive: true })
  writeFileSync(join(subagents, `${child}.json`), JSON.stringify({ conversationId: child, state: "SUBAGENT_STATE_ALIVE" }))
  expect(background.childrenAtWork?.(id)).toBe(true)
})

test("says Antigravity is not installed when there is no CLI to start, and starts the one there is", async () => {
  const saved = { PATH: process.env.PATH, COMET_ANTIGRAVITY: process.env.COMET_ANTIGRAVITY }
  process.env.PATH = ""
  delete process.env.COMET_ANTIGRAVITY
  try {
    expect(() => hooks.launch(tempFolder("antigravity-project"))).toThrow(`Antigravity is not installed. ${INSTALL_PROBLEM}`)
    const agy = join(tempFolder("antigravity-bin"), "agy")
    writeFileSync(agy, "#!/bin/sh\nexit 0\n")
    chmodSync(agy, 0o755)
    process.env.COMET_ANTIGRAVITY = agy
    await hooks.launch(tempFolder("antigravity-project")).exited
  } finally {
    process.env.PATH = saved.PATH
    if (saved.COMET_ANTIGRAVITY === undefined) delete process.env.COMET_ANTIGRAVITY
    else process.env.COMET_ANTIGRAVITY = saved.COMET_ANTIGRAVITY
  }
})

test("needs a sign-in only when the browser helper prints Google's sign-in link", () => {
  const link = "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&response_type=code&state=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A40123%2F"
  expect(hooks.needsSignIn?.(`COMET_ANTIGRAVITY_SIGN_IN ${link}`)).toBe(true)
  expect(hooks.needsSignIn?.("Loading settings")).toBe(false)
})

test("tells the app the account is signed out and drops its plan usage, and tells the turn to sign in first", () => {
  published.length = 0
  expect(hooks.signedOut()).toBe("Sign in to Antigravity in Settings, then send again.")
  expect(published).toEqual([{ state: "signed-out", problem: SIGN_IN_PROBLEM }])
  expect(cleared).toBe(1)
})

test("tells the app the models a session reports", () => {
  published.length = 0
  hooks.learn(FAKE_OPTIONS, true)
  expect(published).toEqual([{ models: new ModelCache(modelsPath).options() }])
  expect(new ModelCache(modelsPath).options().map((model) => model.value)).toEqual(["default", "gemini-pro", "claude-sonnet"])
})
