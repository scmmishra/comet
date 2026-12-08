import { expect, test } from "bun:test"
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { PermissionMode } from "@comet/protocol"
import { tempFolder, until, useTempHome } from "../../test-support"
import type { AgentReading } from "../agent"
import { RpcError } from "../json-rpc"
import type { PermissionRequest, ToolCall } from "../acp/protocol"
import { FAKE_OPTIONS } from "../acp/test-agent"
import { antigravityFlavor, INSTALL_PROBLEM, SIGN_IN_PROBLEM } from "./flavor"
import { CommandCache } from "./commands"
import { brainFolder, commandsPath, geminiHome, logsFolder, modelsPath } from "./home"
import { ModelCache } from "./models"

useTempHome()

const published: AgentReading[] = []
const flavor = antigravityFlavor({ publish: (reading) => published.push(reading), compactIdle: () => false }, new ModelCache(modelsPath), new CommandCache(commandsPath))

test("names itself Comet, and runs each of Comet's modes the CLI has, asking in the one it lacks", () => {
  expect(flavor.connect).toEqual({ clientInfo: { name: "comet", version: expect.any(String) }, authMethod: "oauth-personal" })
  const modes: PermissionMode[] = ["default", "acceptEdits", "auto", "bypassPermissions"]
  expect(modes.map((mode) => flavor.modeId(mode))).toEqual(["default", "accept-edits", "auto", "default"])
})

test("runs a tab set to Auto in agy's default mode once a session listed no auto mode", () => {
  flavor.learnModes?.(["default", "accept-edits"])
  expect(flavor.modeId("auto")).toBe("default")
  expect(flavor.modeId("acceptEdits")).toBe("accept-edits")
  expect(published.at(-1)?.models?.[0]?.permissionModes).toEqual(["default", "acceptEdits"])
  flavor.learnModes?.(["default", "accept-edits", "auto"])
  expect(flavor.modeId("auto")).toBe("auto")
})

test("adds Comet's instructions to agy's system prompt only when its initialize says it takes them", () => {
  const advertised = { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } }
  expect(flavor.instructionsMeta?.(advertised, "Use Comet's tools.")).toEqual({ antigravity: { systemPrompt: { append: "Use Comet's tools." } } })
  expect(flavor.instructionsMeta?.({ agentCapabilities: { _meta: { antigravity: { systemPrompt: {} } } } }, "x")).toBeUndefined()
  expect(flavor.instructionsMeta?.({ agentCapabilities: {} }, "x")).toBeUndefined()
  expect(flavor.instructionsMeta?.({}, "x")).toBeUndefined()
})

test("a prompt may be silent for 15 minutes", () => {
  expect(flavor.silence).toMatchObject({ limitMs: 15 * 60_000 })
})

test("knows a session is gone by the agent's exact answer, for that session", () => {
  const gone = (message: string, code: number) => flavor.sessionGone?.(new RpcError(message, code), "s1")
  expect(gone("Session not found: s1", -32002)).toBe(true)
  expect(gone("Session not found: s10", -32002)).toBe(false)
  expect(gone("Session not found: s1", -32603)).toBe(false)
  expect(gone("Failed to read session s1; retry, or load it with session/load", -32603)).toBe(false)
  // A reason the agent adds in the error's data does not hide its answer.
  expect(flavor.sessionGone?.(new RpcError("Session not found: s1", -32002, "No such file."), "s1")).toBe(true)
})

test("reads a permission request whose call id marks an interaction as a question", () => {
  const request = (toolCallId: string): PermissionRequest => ({ sessionId: "s1", toolCall: { toolCallId }, options: [] })
  expect(flavor.isQuestion?.(request("interaction_1"))).toBe(true)
  expect(flavor.isQuestion?.(request("t1"))).toBe(false)
})

test("asks the questions of agy's forms", () => {
  const form = { sessionId: "s1", mode: "form", message: "1 question", requestedSchema: { properties: { q1: { type: "string", title: "Which?", enum: ["A", "B"] } } } }
  expect(flavor.readForm?.(form)?.questions).toEqual([{ header: "Question 1", question: "Which?", options: [{ label: "A" }, { label: "B" }], multiSelect: false }])
})

test("knows a permission request for one of Comet's own tools by the server its title names", () => {
  const request = (toolCall: Omit<ToolCall, "toolCallId">): PermissionRequest => ({ sessionId: "s1", toolCall: { toolCallId: "call_1", ...toolCall }, options: [] })
  // As agy 1.5.15 asks for an MCP tool: the input holds only the tool's arguments.
  expect(flavor.isCometTool?.(request({ title: "Run mcp_comet_delegate", kind: "other", rawInput: { toolSummary: "Delegate", agent: "codex" } }))).toBe(true)
  expect(flavor.isCometTool?.(request({ title: "Run mcp_comet_list_agents?", kind: "other" }))).toBe(true)
  expect(flavor.isCometTool?.(request({ title: "Run mcp_github_create_issue", kind: "other" }))).toBe(false)
  expect(flavor.isCometTool?.(request({ title: "Running delegate", kind: "other" }))).toBe(false)
  // A command whose title looks like one of Comet's tools.
  expect(flavor.isCometTool?.(request({ title: "Run mcp_comet_delegate", kind: "execute" }))).toBe(false)
  expect(flavor.isCometTool?.(request({ title: "Run mcp_comet_delegate", rawInput: { CommandLine: "Run mcp_comet_delegate" } }))).toBe(false)
})

test("holds a turn for a command or a scheduled wake that runs past the prompt, but not for a daemon", () => {
  const background = flavor.background!
  const command = (rawInput: unknown): ToolCall => ({ toolCallId: "t1", kind: "execute", title: "sleep 20", status: "in_progress", rawInput })
  expect(background.outlivesPrompt(command({ CommandLine: "sleep 20", IsDaemon: false }))).toBe(true)
  // A call may leave IsDaemon out.
  expect(background.outlivesPrompt(command({ CommandLine: "sleep 20" }))).toBe(true)
  // A call may have no input at all.
  expect(background.outlivesPrompt(command(undefined))).toBe(true)
  expect(background.outlivesPrompt(command(null))).toBe(true)
  expect(background.outlivesPrompt(command({ CommandLine: "python3 -m http.server", IsDaemon: true }))).toBe(false)
  expect(background.outlivesPrompt({ toolCallId: "t2", kind: "other", title: "Run schedule", rawInput: { DurationSeconds: 20 } })).toBe(true)
  expect(background.outlivesPrompt({ toolCallId: "t3", kind: "read", title: "Read a.ts" })).toBe(false)
  expect(background.endsReply({ sessionUpdate: "usage_update", used: 1, size: 2 })).toBe(true)
  expect(background.endsReply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DONE" } })).toBe(false)
})

test("waits for a wake agy has queued in the session's inbox", () => {
  const id = "00000000-0000-0000-0000-000000000001"
  expect(flavor.background!.pendingReply?.(id)).toBe(false)
  const inbox = join(brainFolder(id), ".system_generated", "messages")
  mkdirSync(inbox, { recursive: true })
  writeFileSync(join(inbox, "m1.json"), JSON.stringify({ id: "m1", priority: "MESSAGE_PRIORITY_HIGH" }))
  expect(flavor.background!.pendingReply?.(id)).toBe(true)
})

test("names agy's subagent calls in the thread", () => {
  expect(flavor.tools.title?.({ toolCallId: "t1", title: "Run invoke_subagent", kind: "other", rawInput: { Role: "Researcher" } })).toBe("Started a subagent: Researcher")
})

test("holds a turn while subagents agy started in it still work", () => {
  const background = flavor.background!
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
  // The user's own agy on the PATH must not answer for the test.
  process.env.PATH = ""
  delete process.env.COMET_ANTIGRAVITY
  try {
    expect(() => flavor.launch(tempFolder("antigravity-project"))).toThrow(`Antigravity is not installed. ${INSTALL_PROBLEM}`)
    const agy = join(tempFolder("antigravity-bin"), "agy")
    writeFileSync(agy, "#!/bin/sh\nexit 0\n")
    chmodSync(agy, 0o755)
    process.env.COMET_ANTIGRAVITY = agy
    await flavor.launch(tempFolder("antigravity-project")).exited
  } finally {
    process.env.PATH = saved.PATH
    if (saved.COMET_ANTIGRAVITY === undefined) delete process.env.COMET_ANTIGRAVITY
    else process.env.COMET_ANTIGRAVITY = saved.COMET_ANTIGRAVITY
  }
})

test("a session's first prompt waits until agy has loaded the user's MCP servers, and the log agy kept for it goes", async () => {
  const saved = process.env.COMET_ANTIGRAVITY
  let calls = 0
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ states: [{ spec: { serverName: "github" }, status: ++calls < 3 ? "MCP_SERVER_STATUS_PENDING" : "MCP_SERVER_STATUS_READY" }] }),
  })
  const config = join(geminiHome(), "config")
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, "mcp_config.json"), JSON.stringify({ mcpServers: { github: { command: "gh" } } }))
  // An agy that writes the line naming its language server's port to the log it is given, then runs until stopped.
  const agy = join(tempFolder("antigravity-bin"), "agy")
  const line = `I0101 10:00:00.000000 1 server.go:1] Language server listening on random port at ${server.port} for HTTP`
  writeFileSync(agy, `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = --log-file ] && echo '${line}' > "$2"; shift; done\nexec sleep 30\n`)
  chmodSync(agy, 0o755)
  process.env.COMET_ANTIGRAVITY = agy
  try {
    const started = flavor.launch(tempFolder("antigravity-project"))
    await until(() => readdirSync(logsFolder()).length === 1 && readFileSync(join(logsFolder(), readdirSync(logsFolder())[0]!), "utf8").includes(line))
    await flavor.loaded?.(started)
    expect(calls).toBe(3)
    started.close()
    await started.exited
    await until(() => readdirSync(logsFolder()).length === 0)
  } finally {
    server.stop()
    rmSync(join(config, "mcp_config.json"))
    if (saved === undefined) delete process.env.COMET_ANTIGRAVITY
    else process.env.COMET_ANTIGRAVITY = saved
  }
})

test("needs a sign-in only when the browser helper prints Google's sign-in link", () => {
  const link = "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&response_type=code&state=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A40123%2F"
  expect(flavor.needsSignIn?.(`COMET_ANTIGRAVITY_SIGN_IN ${link}`)).toBe(true)
  expect(flavor.needsSignIn?.("Loading settings")).toBe(false)
})

test("tells the app the account is signed out, and the turn to sign in first", () => {
  published.length = 0
  expect(flavor.signedOut()).toBe("Sign in to Antigravity in Settings, then send again.")
  expect(published).toEqual([{ state: "signed-out", problem: SIGN_IN_PROBLEM }])
})

test("tells the app the models a session reports", () => {
  published.length = 0
  flavor.learn(FAKE_OPTIONS, true)
  expect(published).toEqual([{ models: new ModelCache(modelsPath).options() }])
  expect(new ModelCache(modelsPath).options().map((model) => model.value)).toEqual(["default", "gemini-pro", "claude-sonnet"])
})
