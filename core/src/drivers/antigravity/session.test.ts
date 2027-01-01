import { afterEach, expect, jest, setSystemTime, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { RunSettings, ThreadEvent, ThreadItem } from "@comet/protocol"
import { until, useTempHome } from "../../test-support"
import type { DriverSessionConfig, Emit } from "../../engine/driver"
import { SessionRuns, type RunOutcome } from "../../engine/run"
import { SessionRunner } from "../../engine/session"
import { unfinishedResult } from "../../engine/steps"
import { LoopStore } from "../../engine/store"
import { brainFolder, modelsPath } from "./home"
import { ModelCache } from "./models"
import { FAKE_OPTIONS, fakeAcpAgent } from "./test-agent"
import { CHILD_POLL_MS, HOLD_LIMIT_MS, REPLY_LIMIT_MS, SETTLE_MS, type BackgroundWork, type SilenceWatch } from "./after-prompt"
import type { ChildSnapshot, ChildTranscriptState } from "./children"
import type { PromptCheck } from "./prompt-outcome"
import { START_TIMEOUT_MS, type ConfigOption, type SessionUpdate } from "./protocol"
import { antigravityBackground, AntigravitySession, CANCEL_EXIT_GRACE_MS, type AntigravityHooks } from "./session"
import { acpToolReader } from "./tools"

const SETTINGS: RunSettings = { agent: "antigravity", model: "claude-sonnet", effort: "low", permissionMode: "bypassPermissions" }
const TOOLS = { name: "comet", url: "http://127.0.0.1:9/mcp", authorization: "Bearer t", timeoutMs: 60_000, autoApprovedTools: ["list_agents", "delegate", "show", "move_to_worktree", "open_file", "open_diff", "mcp_search", "mcp_describe"], instructions: "Hand work to other agents." }
const SIGN_IN_LINE = "SIGN IN https://example.com/sign-in"
const SIGN_IN_TO_SEND = "Sign in, then send again."

const stores: LoopStore[] = []
useTempHome()
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})

function start(options: Partial<DriverSessionConfig> = {}, handlers: Parameters<typeof fakeAcpAgent>[0] = {}, check?: PromptCheck, background?: BackgroundWork, silence?: SilenceWatch, parts: Partial<AntigravityHooks> = {}, emit?: Emit) {
  const agents = [fakeAcpAgent(handlers)]
  const events: ThreadEvent[] = []
  const ids: string[] = []
  const learned: { readonly options: readonly ConfigOption[]; readonly opened: boolean }[] = []
  const store = new LoopStore(":memory:")
  stores.push(store)
  let signedOut = 0
  const models = new ModelCache(modelsPath)
  const hooks: AntigravityHooks = {
    launch: () => agents.at(-1)!.process,
    connect: { clientInfo: { name: "fake-client", version: "1.0.0" }, authMethod: "fake-auth" },
    modeId: (mode) => (mode === "bypassPermissions" ? "never-ask" : "default"),
    tools: acpToolReader,
    isQuestion: (request) => request.toolCall.toolCallId.startsWith("question_"),
    allowsCometTool: (request, mode) => request.toolCall.title === "Run comet" || (mode === "auto" && request.toolCall.title === "Run comet in Auto"),
    needsSignIn: (line) => line.startsWith("SIGN IN "),
    signedOut: () => {
      signedOut++
      return SIGN_IN_TO_SEND
    },
    learn: (found, opened) => { learned.push({ options: found, opened }); models.learn(found, opened) },
    modelName: models.name,
    sessionGone: (error, sessionId) => error.code === -32002 && error.reason === `Session not found: ${sessionId}`,
    ...(check ? { watchPrompt: () => check } : {}),
    ...(background ? { background } : {}),
    ...(silence ? { silence } : {}),
    ...parts,
  }
  const config: DriverSessionConfig = { settings: SETTINGS, onSessionId: (id) => void ids.push(id), ...options }
  const recorder = store.recorder("antigravity", "/repo", config)
  const session = new SessionRunner((emit, cfg) => new AntigravitySession("/repo", emit, cfg, hooks), (event) => { events.push(event); emit?.(event) }, config, recorder)
  const threads = {
    list: async ([dir]: readonly string[]) => store.list("antigravity", dir!),
    history: async (_dir: string, id: string) => {
      recorder?.flush()
      return store.history("antigravity", id)
    },
  }
  const items = () => events.flatMap((event) => (event.kind === "item" ? [event.item] : []))
  const last = <T extends ThreadItem["type"]>(type: T) => items().findLast((item): item is Extract<ThreadItem, { type: T }> => item.type === type)
  return { session, agents, agent: () => agents.at(-1)!, events, items, last, ids, learned, threads, signedOut: () => signedOut }
}

test("runs a turn: starts the session in the tab's settings, sends the message and streams the reply", async () => {
  const run = start({ tools: TOOLS })
  const image = { mediaType: "image/png" as const, data: "aGk=" }
  run.session.send("Fix the build", [image])
  expect(run.session.busy).toBe(true)
  await until(() => run.agent().sent("session/prompt").length === 1)
  const agent = run.agent()

  expect(agent.written.map((message) => message.method)).toEqual(["initialize", "authenticate", "session/new", "session/set_mode", "session/set_config_option", "session/set_config_option", "session/prompt"])
  expect(agent.sent("session/new")[0]).toEqual({ cwd: "/repo", mcpServers: [{ type: "http", name: "comet", url: TOOLS.url, headers: [{ name: "Authorization", value: "Bearer t" }] }] })
  expect(agent.sent("session/set_mode")[0]).toEqual({ sessionId: "s1", modeId: "never-ask" })
  expect(agent.sent("session/set_config_option")).toEqual([
    { sessionId: "s1", configId: "model", value: "claude-sonnet" },
    { sessionId: "s1", configId: "thinking", value: "low" },
  ])
  expect(agent.sent("session/prompt")[0]).toEqual({
    sessionId: "s1",
    prompt: [
      { type: "text", text: "<comet_instructions>\nHand work to other agents.\n</comet_instructions>\n\n<user_request>\nFix the build\n</user_request>" },
      { type: "image", data: "aGk=", mimeType: "image/png" },
    ],
  })
  expect(run.ids).toEqual(["s1"])
  expect(run.events).toContainEqual({ kind: "init", model: "Claude Sonnet" })
  expect(run.learned[0]).toEqual({ options: FAKE_OPTIONS, opened: true })
  expect(run.learned.at(-1)?.opened).toBe(false)
  expect(run.learned.at(-1)?.options.map((option) => option.currentValue)).toEqual(["claude-sonnet", "low"])

  agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } })
  agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "." } })
  await until(() => run.events.some((event) => event.kind === "text.delta"))
  agent.endTurn()
  await until(() => !run.session.busy)

  const user = run.items()[0]!
  expect(user).toMatchObject({ type: "user", text: "Fix the build", images: [image] })
  expect(run.last("text")).toMatchObject({ text: "Done.", done: true })
  expect(run.last("result")).toMatchObject({ id: `result:${user.id}`, isError: false })
  expect(run.last("result")?.stopped).toBeUndefined()
  expect(run.last("result")!.durationMs).toBeGreaterThanOrEqual(0)
  expect(run.last("result")!.durationMs).toBeLessThan(60_000)
  expect(run.events.at(-1)).toEqual({ kind: "status", busy: false })
  expect((await run.threads.history("/repo", "s1")).map((item) => item.type)).toEqual(["user", "text", "result"])

  run.session.send("Again")
  await until(() => agent.sent("session/prompt").length === 2)
  expect(agent.sent("session/prompt")[1].prompt).toEqual([{ type: "text", text: "Again" }])
  expect(agent.sent("initialize").length).toBe(1)
})

test("tells the flavor the modes a session lists before it sets the tab's mode", async () => {
  let listed: readonly string[] | undefined
  const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "accept-edits", name: "Accept edits" }] }
  const modeId = () => (listed?.includes("never-ask") ? "never-ask" : "default")
  const run = start({}, { "session/new": () => ({ sessionId: "s1", configOptions: FAKE_OPTIONS, modes }) }, undefined, undefined, undefined, { learnModes: (ids) => void (listed = ids), modeId })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(listed).toEqual(["default", "accept-edits"])
  expect(run.agent().sent("session/set_mode")).toEqual([])
})

test("gives the tools' instructions in the session's setup when the flavor can, not with the first message", async () => {
  const agentCapabilities = { _meta: { fake: { instructions: true } } }
  const instructionsMeta: AntigravityHooks["instructionsMeta"] = (agent, instructions) => (agent.agentCapabilities?._meta?.fake ? { fake: { instructions } } : undefined)
  const run = start({ tools: TOOLS }, { initialize: () => ({ protocolVersion: 1, agentCapabilities }) }, undefined, undefined, undefined, { instructionsMeta })
  run.session.send("Fix the build")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.agent().sent("session/new")[0]._meta).toEqual({ fake: { instructions: TOOLS.instructions } })
  expect(run.agent().sent("session/prompt")[0].prompt).toEqual([{ type: "text", text: "Fix the build" }])
})

test("waits for what the agent loads after its session opens before the first prompt", async () => {
  let loaded = () => {}
  const run = start({}, {}, undefined, undefined, undefined, { loaded: () => new Promise<void>((resolve) => (loaded = resolve)) })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/set_config_option").length === 2)
  await Bun.sleep(10)
  expect(run.agent().sent("session/prompt")).toEqual([])
  loaded()
  await until(() => run.agent().sent("session/prompt").length === 1)
})

test("a stop while the agent loads ends its process, and the turn as stopped", async () => {
  const run = start({}, {}, undefined, undefined, undefined, { loaded: (process) => process.exited.then(() => {}) })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/set_config_option").length === 2)
  void run.session.interrupt()
  await until(() => !run.session.busy)
  expect(run.last("result")).toMatchObject({ stopped: true, isError: false })
  expect(run.agent().sent("session/prompt")).toEqual([])
})

test("hands the commands agy offers to the folder's list, without emitting thread items", async () => {
  const learned: [string, readonly unknown[]][] = []
  const run = start({}, {}, undefined, undefined, undefined, { learnCommands: (dir, commands) => void learned.push([dir, commands]) })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  const commands = [{ name: "goal", description: "Set a goal", input: { hint: "<goal>" } }]
  run.agent().update({ sessionUpdate: "available_commands_update", availableCommands: commands })
  await until(() => learned.length === 1)
  expect(learned).toEqual([["/repo", commands]])
  expect(run.items().map((item) => item.type)).toEqual(["user"])
})

test("leaves no saved thread for an ephemeral session", async () => {
  const run = start({ ephemeral: true })
  run.session.send("Review this")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.ids).toEqual(["s1"])
  expect(await run.threads.list(["/repo"])).toEqual([])
})

test("changes the mode and model of a running session, and leaves the agent's default model alone", async () => {
  const run = start({ settings: { ...SETTINGS, model: "default", effort: undefined, permissionMode: "default" } })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.agent().sent("session/set_mode")).toEqual([])
  expect(run.agent().sent("session/set_config_option")).toEqual([])
  await run.session.configure({ ...SETTINGS, effort: "high" })
  expect(run.agent().sent("session/set_mode")).toEqual([{ sessionId: "s1", modeId: "never-ask" }])
  expect(run.agent().sent("session/set_config_option")).toEqual([{ sessionId: "s1", configId: "model", value: "claude-sonnet" }])
  await run.session.configure({ ...SETTINGS, effort: "low" })
  expect(run.agent().sent("session/set_config_option").at(-1)).toEqual({ sessionId: "s1", configId: "thinking", value: "low" })
})

test("tells the tab a mode the agent switches to by itself, as Comet's mode that maps to it", async () => {
  const modes: string[] = []
  const run = start({ onModeChanged: (mode) => void modes.push(mode) })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "current_mode_update", currentModeId: "never-ask" })
  await flush()
  expect(modes).toEqual([])
  run.agent().update({ sessionUpdate: "current_mode_update", currentModeId: "default" })
  await flush()
  expect(modes).toEqual(["default"])
  await run.session.configure({ ...SETTINGS, permissionMode: "default" })
  expect(run.agent().sent("session/set_mode")).toEqual([{ sessionId: "s1", modeId: "never-ask" }])
})

test("keeps the tab's mode when the agent switches to a mode Comet does not offer, and puts it back on the next change of settings", async () => {
  const modes: string[] = []
  const run = start({ onModeChanged: (mode) => void modes.push(mode) })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "current_mode_update", currentModeId: "plan" })
  await flush()
  expect(modes).toEqual([])
  await run.session.configure({ ...SETTINGS, effort: "high" })
  expect(run.agent().sent("session/set_mode")).toEqual([
    { sessionId: "s1", modeId: "never-ask" },
    { sessionId: "s1", modeId: "never-ask" },
  ])
})

test("cancels a turn and waits for its prompt to answer, then ends it as stopped", async () => {
  const run = start()
  run.session.send("Long task")
  await until(() => run.agent().sent("session/prompt").length === 1)
  await run.session.interrupt()
  expect(run.agent().sent("session/cancel")).toEqual([{ sessionId: "s1" }])
  expect(run.events.at(-1)).toMatchObject({ kind: "stopping", unresponsive: false })
  expect(run.session.busy).toBe(true)
  run.agent().endTurn("cancelled")
  await until(() => !run.session.busy)
  expect(run.last("result")).toMatchObject({ isError: false, stopped: true })
})

test("stops a turn whose agent does not answer as it starts: ends its process, and the next message starts it again", async () => {
  const run = start({}, { initialize: () => new Promise(() => {}) })
  run.session.send("Hello")
  await until(() => run.agent().sent("initialize").length === 1)
  const stuck = run.agent()
  await run.session.interrupt()
  await until(() => !run.session.busy)
  expect(run.last("result")).toMatchObject({ isError: false, stopped: true })
  expect(run.items().filter((item) => item.type === "error")).toEqual([])
  await stuck.process.exited

  run.agents.push(fakeAcpAgent())
  run.session.send("Again")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.agent().sent("session/new").length).toBe(1)
})

test.each(["initialize", "session/new", "session/set_mode"])("a session closed while its agent answers %s sends no prompt", async (method) => {
  const { promise, resolve } = Promise.withResolvers<unknown>()
  const run = start({}, { [method]: () => promise })
  run.session.send("Hello")
  await until(() => run.agent().sent(method).length === 1)
  run.session.close()
  const shown = run.events.length
  resolve({ sessionId: "s1" })
  await Bun.sleep(20)
  expect(run.agent().sent("session/prompt")).toEqual([])
  expect(run.events.length).toBe(shown)
})

test("fails a turn whose agent does not answer as it starts, once the bound passes", async () => {
  const run = start({}, { initialize: () => new Promise(() => {}) })
  jest.useFakeTimers()
  try {
    run.session.send("Hello")
    jest.advanceTimersByTime(START_TIMEOUT_MS)
  } finally {
    jest.useRealTimers()
  }
  await until(() => !run.session.busy)
  expect(run.last("error")?.message).toBe("The agent did not answer initialize in 90 seconds, so Comet stopped it. The next message starts it again.")
  await run.agent().process.exited
})

test.each([
  ["refusal", "The agent refused this request. Its next turn won't include this message or its reply."],
  ["max_tokens", "The agent stopped because its reply reached the output token limit."],
  ["max_turn_requests", "The agent stopped because it reached its request limit for this turn."],
])("tells the user why a turn that stopped on %s did not finish", async (stopReason, sentence) => {
  const run = start()
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().endTurn(stopReason)
  await until(() => !run.session.busy)
  expect(run.items().filter((item) => item.type === "error")).toMatchObject([{ message: sentence }])
  expect(run.last("result")).toMatchObject({ isError: true })
})

test.each([
  ["end_turn", undefined],
  ["cancelled", true],
])("shows no reason for a turn that stopped on %s", async (stopReason, stopped) => {
  const run = start()
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().endTurn(stopReason)
  await until(() => !run.session.busy)
  expect(run.items().filter((item) => item.type === "error")).toEqual([])
  expect(run.last("result")).toMatchObject({ isError: false })
  expect(run.last("result")?.stopped).toBe(stopped)
})

test("asks for permission, answers with the chosen option, and cancels open requests on close", async () => {
  const run = start()
  run.session.send("Run tests")
  await until(() => run.agent().sent("session/prompt").length === 1)
  const options = [
    { optionId: "once", name: "Allow", kind: "allow_once" },
    { optionId: "always", name: "Always", kind: "allow_always" },
    { optionId: "no", name: "Reject", kind: "reject_once" },
  ]
  const allowed = run.agent().request("session/request_permission", { sessionId: "s1", toolCall: { toolCallId: "t1", title: "Run", kind: "execute", rawInput: { command: "npm test" } }, options })
  await until(() => !!run.last("permission"))
  expect(run.last("permission")).toMatchObject({ requestId: "t1", kind: "command", detail: "npm test", allowSession: true })
  run.session.answerPermission("t1", "allow-session")
  expect(await allowed).toEqual({ outcome: { outcome: "selected", optionId: "always" } })
  expect(run.last("permission")?.answered).toBe(true)

  const asked = run.agent().request("session/request_permission", { sessionId: "s1", toolCall: { toolCallId: "question_1", title: "Which one?" }, options: options.slice(0, 2) })
  await until(() => !!run.last("question"))
  run.session.answerQuestion("question_1", { "Which one?": "Always" })
  expect(await asked).toEqual({ outcome: { outcome: "selected", optionId: "always" } })

  const open = run.agent().request("session/request_permission", { sessionId: "s1", toolCall: { toolCallId: "t2", title: "Edit", kind: "edit" }, options })
  await until(() => run.last("permission")?.requestId === "t2")
  run.session.close()
  expect(await open).toEqual({ outcome: { outcome: "cancelled" } })
})

test("asks a form's questions, answers with what the flavor makes of the answers, and declines a form it cannot read", async () => {
  const readForm: AntigravityHooks["readForm"] = (request) =>
    request.message === "unreadable"
      ? undefined
      : { questions: [{ header: "Q", question: "Which?", options: [{ label: "A" }], multiSelect: false }], respond: (answers) => ({ action: "accept", content: { q1: answers["Which?"] ?? "" } }) }
  const run = start({}, {}, undefined, undefined, undefined, { readForm })
  run.session.send("Ask me")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.agent().sent("initialize")[0].clientCapabilities.elicitation).toEqual({ form: {} })

  const form = { sessionId: "s1", toolCallId: "call_1", mode: "form", message: "1 question", requestedSchema: { type: "object", properties: {} } }
  const answered = run.agent().request("elicitation/create", form)
  await until(() => !!run.last("question"))
  expect(run.last("question")).toEqual({ type: "question", id: "question:call_1", requestId: "call_1", questions: [{ header: "Q", question: "Which?", options: [{ label: "A" }], multiSelect: false }] })
  run.session.answerQuestion("call_1", { "Which?": "A" })
  expect(await answered).toEqual({ action: "accept", content: { q1: "A" } })

  const dismissed = run.agent().request("elicitation/create", { ...form, toolCallId: "call_2" })
  await until(() => run.last("question")?.requestId === "call_2")
  run.session.answerQuestion("call_2", undefined)
  expect(await dismissed).toEqual({ action: "cancel" })

  expect(await run.agent().request("elicitation/create", { ...form, message: "unreadable" })).toEqual({ action: "decline" })

  const open = run.agent().request("elicitation/create", { ...form, toolCallId: "call_3" })
  await until(() => run.last("question")?.requestId === "call_3")
  run.session.close()
  expect(await open).toEqual({ action: "cancel" })
})

test("allows a call of Comet's own tools once without asking, unless the request offers no way to allow it once", async () => {
  const run = start()
  run.session.send("Hand this to Codex")
  await until(() => run.agent().sent("session/prompt").length === 1)
  const options = [
    { optionId: "always", name: "Always", kind: "allow_always" },
    { optionId: "once", name: "Allow", kind: "allow_once" },
    { optionId: "no", name: "Deny", kind: "reject_once" },
  ]
  const toolCall = { toolCallId: "t1", title: "Run comet", kind: "other" }
  expect(await run.agent().request("session/request_permission", { sessionId: "s1", toolCall, options })).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
  expect(run.last("permission")).toBeUndefined()

  const asked = run.agent().request("session/request_permission", { sessionId: "s1", toolCall: { ...toolCall, toolCallId: "t2" }, options: [options[0], options[2]] })
  await until(() => !!run.last("permission"))
  expect(run.last("permission")).toMatchObject({ requestId: "t2" })
  run.session.answerPermission("t2", "decline")
  expect(await asked).toEqual({ outcome: { outcome: "selected", optionId: "no" } })
})

test("lets the tab's mode decide which of Comet's own tools run without asking", async () => {
  const options = [{ optionId: "once", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }]
  const toolCall = { toolCallId: "t1", title: "Run comet in Auto", kind: "other" }
  const auto = start({ settings: { ...SETTINGS, permissionMode: "auto" } })
  auto.session.send("Search the web")
  await until(() => auto.agent().sent("session/prompt").length === 1)
  expect(await auto.agent().request("session/request_permission", { sessionId: "s1", toolCall, options })).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
  expect(auto.last("permission")).toBeUndefined()

  const asking = start({ settings: { ...SETTINGS, permissionMode: "default" } })
  asking.session.send("Search the web")
  await until(() => asking.agent().sent("session/prompt").length === 1)
  const asked = asking.agent().request("session/request_permission", { sessionId: "s1", toolCall, options })
  await until(() => !!asking.last("permission"))
  asking.session.answerPermission("t1", "decline")
  expect(await asked).toEqual({ outcome: { outcome: "selected", optionId: "no" } })
})

test("blocks session-wide approval for multiplexed MCP tools on custom tool server names too", async () => {
  const run = start({ tools: { ...TOOLS, name: "custom" } })
  run.session.send("Call an external MCP tool")
  await until(() => run.agent().sent("session/prompt").length === 1)
  const options = [
    { optionId: "always", name: "Always", kind: "allow_always" },
    { optionId: "once", name: "Allow", kind: "allow_once" },
    { optionId: "no", name: "Deny", kind: "reject_once" },
  ]
  const asked = run.agent().request("session/request_permission", {
    sessionId: "s1",
    toolCall: { toolCallId: "t-mcp", title: "Run mcp_custom_mcp_call", kind: "other" },
    options,
  })
  await until(() => run.last("permission")?.requestId === "t-mcp")
  expect(run.last("permission")?.allowSession).toBe(false)
  run.session.answerPermission("t-mcp", "allow-session")
  expect(await asked).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
})

test("fails the turn with the sign-in problem when the agent needs a sign-in, and signs the account out", async () => {
  const run = start({}, { authenticate: () => Promise.reject({ code: -32000, message: "Authentication required" }) })
  run.session.send("Hello")
  await until(() => !run.session.busy)
  expect(run.last("error")?.message).toBe(SIGN_IN_TO_SEND)
  expect(run.signedOut()).toBe(1)
})

test("fails the turn when the agent prints a sign-in link instead of answering, on stdout or stderr", async () => {
  for (const print of ["print", "printError"] as const) {
    const run = start({}, { authenticate: () => new Promise(() => {}) })
    run.session.send("Hello")
    await until(() => run.agent().sent("authenticate").length === 1)
    run.agent()[print](SIGN_IN_LINE)
    await until(() => !run.session.busy)
    expect(run.last("error")?.message).toBe(SIGN_IN_TO_SEND)
    expect(run.signedOut()).toBe(1)
  }
})

test("fails a turn whose process dies with its exit code and the end of its stderr, and resumes the session on the next message", async () => {
  const run = start()
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().die("Traceback: out of memory", 3)
  await until(() => !run.session.busy)
  expect(run.last("error")?.message).toBe("The fake agent exited with code 3.\n\nTraceback: out of memory")

  run.agents.push(fakeAcpAgent())
  run.session.send("Again")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.agent().sent("session/new")).toEqual([])
  expect(run.agent().sent("session/resume")[0]).toMatchObject({ sessionId: "s1", cwd: "/repo" })
})

const unreadable = () => Promise.reject({ code: -32603, message: "Failed to read session s1; retry, or load it with session/load" })

test("a session the agent no longer has is dropped, and the next message starts a new one", async () => {
  let lost = 0
  const run = start({ resume: "s1", tools: TOOLS, onSessionLost: () => void lost++ }, { "session/resume": unreadable, "session/load": () => Promise.reject({ code: -32002, message: "Session not found: s1" }) })
  run.session.send("Hello")
  await until(() => !run.session.busy)
  expect(run.items().filter((item) => item.type === "error")).toEqual([expect.objectContaining({ message: "The agent could not find the earlier conversation. Your next message starts a new conversation in this tab." })])
  expect(lost).toBe(1)

  run.agents.push(fakeAcpAgent({ "session/new": () => ({ sessionId: "s2" }) }))
  run.session.send("Again")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.agent().sent("session/resume")).toEqual([])
  expect(run.ids).toEqual(["s2"])
  expect(run.agent().sent("session/prompt")[0].prompt[0].text).toContain(TOOLS.instructions)
})

test.each([
  ["could not read it either", () => Promise.reject({ code: -32603, message: "Failed to load session s1: file is not a database" })],
  ["does not know another session", () => Promise.reject({ code: -32002, message: "Session not found: s2" })],
  ["loads it", () => ({})],
])("a session whose resume fails stays when the agent %s, and what a load replays does not show", async (_, load) => {
  let lost = 0
  const run = start({ resume: "s1", onSessionLost: () => void lost++ }, {
    "session/resume": unreadable,
    "session/load": () => {
      run.agent().update(text("An old reply."))
      return load()
    },
  })
  run.session.send("Hello")
  await until(() => !run.session.busy)
  expect(run.last("error")?.message).toContain("Failed to read session s1")
  expect(run.last("text")).toBeUndefined()
  expect(lost).toBe(0)

  run.agents.push(fakeAcpAgent())
  run.session.send("Again")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.agent().sent("session/resume")[0]).toMatchObject({ sessionId: "s1" })
})

test("ends every open tool call as unfinished when the process dies mid-turn", async () => {
  const run = start()
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Run", kind: "execute", status: "in_progress", rawInput: { command: "npm test" } })
  run.agent().update({ sessionUpdate: "tool_call", toolCallId: "t2", title: "Read", kind: "read", status: "pending" })
  run.agent().update({ sessionUpdate: "tool_call", toolCallId: "t3", title: "Search", kind: "search", status: "completed" })
  await until(() => run.items().filter((item) => item.type === "tool").length === 3)
  run.agent().die("crashed", 1)
  await until(() => !run.session.busy)
  const tool = (id: string) => run.items().findLast((item) => item.type === "tool" && item.id === id)
  expect(tool("t1")).toMatchObject({ result: unfinishedResult("failed"), label: "Failed npm" })
  expect(tool("t2")).toMatchObject({ result: unfinishedResult("failed") })
  expect(tool("t3")).toMatchObject({ result: { output: "", isError: false } })
})

test("ends only the tool calls the agent never started when its prompt fails with an error", async () => {
  const run = start()
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Run", kind: "execute", status: "in_progress", rawInput: { command: "npm test" } })
  run.agent().update({ sessionUpdate: "tool_call", toolCallId: "t2", title: "Read", kind: "read" })
  await until(() => run.items().filter((item) => item.type === "tool").length === 2)
  run.agent().failTurn("Internal error")
  await until(() => !run.session.busy)
  const tool = (id: string) => run.items().findLast((item) => item.type === "tool" && item.id === id)
  expect(tool("t1")).not.toHaveProperty("result")
  expect(tool("t2")).toMatchObject({ result: unfinishedResult("failed") })
  expect(run.last("error")?.message).toBe("Internal error")
})

test("shows the reason the agent puts in its error's data", async () => {
  const run = start()
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().failTurn("Internal error", -32603, { details: "The model is overloaded." })
  await until(() => !run.session.busy)
  expect(run.last("error")?.message).toBe("Internal error\n\nThe model is overloaded.")
})

test("fails a turn the flavor's check finds failed, in place of the reply that only repeats the error", async () => {
  const run = start({}, {}, () => ({ message: "The model rejected the thread.", repeats: (text) => text.trim() === "! rejected" }))
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n! rejected\n" } })
  await until(() => run.items().some((item) => item.type === "text"))
  const reply = run.last("text")!
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.events).toContainEqual({ kind: "items.remove", ids: [reply.id] })
  expect(run.last("error")?.message).toBe("The model rejected the thread.")
  expect(run.last("result")).toMatchObject({ isError: true })
  expect((await run.threads.history("/repo", "s1")).map((item) => item.type)).toEqual(["user", "error", "result"])
})

test("a refusal reads as the flavor's check words it, else in general words", async () => {
  const heard: (string | undefined)[] = []
  const run = start({}, {}, (stopReason) => {
    heard.push(stopReason)
    return stopReason === "refusal" ? { message: "Quota reached." } : undefined
  })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().endTurn("refusal")
  await until(() => !run.session.busy)
  expect(heard).toEqual(["refusal"])
  expect(run.items().filter((item) => item.type === "error").map((item) => item.type === "error" && item.message)).toEqual(["Quota reached."])

  const plain = start()
  plain.session.send("Hello")
  await until(() => plain.agent().sent("session/prompt").length === 1)
  plain.agent().endTurn("refusal")
  await until(() => !plain.session.busy)
  expect(plain.last("error")?.message).toBe("The agent refused this request. Its next turn won't include this message or its reply.")
})

test("keeps a reply that says more than the error, and does not check a stopped turn", async () => {
  let checked = 0
  const run = start({}, {}, () => {
    checked++
    return { message: "Failed.", repeats: () => false }
  })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partly done." } })
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.last("text")).toMatchObject({ text: "Partly done.", done: true })
  expect(run.last("error")?.message).toBe("Failed.")

  run.session.send("Again")
  await until(() => run.agent().sent("session/prompt").length === 2)
  await run.session.interrupt()
  run.agent().endTurn("cancelled")
  await until(() => !run.session.busy)
  expect(checked).toBe(1)
  expect(run.last("result")).toMatchObject({ isError: false, stopped: true })
})

test("a stopped turn ends the tool calls it left open as stopped, whether its prompt answers or the user forces the stop", async () => {
  const run = start()
  const tool = (id: string) => run.items().findLast((item) => item.type === "tool" && item.id === id)
  const stop = async (force: boolean) => {
    run.session.send("Hello")
    await until(() => run.agent().sent("session/prompt").length === (force ? 2 : 1))
    run.agent().update({ sessionUpdate: "tool_call", toolCallId: `run-${force}`, title: "Run", kind: "execute", status: "in_progress", rawInput: { command: "npm test" } })
    run.agent().update({ sessionUpdate: "tool_call", toolCallId: `done-${force}`, title: "Search", kind: "search", status: "completed" })
    await until(() => tool(`done-${force}`) !== undefined)
    await run.session.interrupt()
    if (force) expect(run.session.forceStop()).toBe(true)
    else run.agent().endTurn("cancelled")
    await until(() => !run.session.busy)
    expect(tool(`run-${force}`)).toMatchObject({ result: unfinishedResult("stopped"), label: "Stopped npm" })
    expect(tool(`done-${force}`)).toMatchObject({ result: { output: "", isError: false } })
    expect(run.last("result")).toMatchObject({ isError: false, stopped: true })
  }
  await stop(false)
  await stop(true)
})

test("force stop does nothing while no stop is asked", async () => {
  const run = start()
  expect(run.session.forceStop()).toBe(false)
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.session.forceStop()).toBe(false)
  expect(run.session.busy).toBe(true)
  expect(run.last("result")).toBeUndefined()
})

test("a stop asked before the prompt goes out cancels the turn, and sends no prompt", async () => {
  const run = start()
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().endTurn()
  await until(() => !run.session.busy)
  run.session.send("Again")
  await run.session.interrupt()
  await until(() => !run.session.busy)
  expect(run.last("result")).toMatchObject({ isError: false, stopped: true })
  expect(run.agent().sent("session/prompt")).toHaveLength(1)
})

test("answering a permission with cancel stops the turn", async () => {
  const run = start()
  run.session.send("Run tests")
  await until(() => run.agent().sent("session/prompt").length === 1)
  const asked = run.agent().request("session/request_permission", { sessionId: "s1", toolCall: { toolCallId: "t1", title: "Run", kind: "execute" }, options: [{ optionId: "once", name: "Allow", kind: "allow_once" }] })
  await until(() => !!run.last("permission"))
  run.session.answerPermission("t1", "cancel")
  expect(await asked).toEqual({ outcome: { outcome: "cancelled" } })
  expect(run.agent().sent("session/cancel")).toEqual([{ sessionId: "s1" }])
  run.agent().endTurn("cancelled")
  await until(() => !run.session.busy)
  expect(run.last("result")).toMatchObject({ stopped: true })
})

test("an answer of the wrong kind, or to a request that is not open, changes nothing", async () => {
  const run = start()
  run.session.send("Run tests")
  await until(() => run.agent().sent("session/prompt").length === 1)
  const options = [{ optionId: "once", name: "Allow", kind: "allow_once" }]
  void run.agent().request("session/request_permission", { sessionId: "s1", toolCall: { toolCallId: "t1", title: "Run", kind: "execute" }, options })
  void run.agent().request("session/request_permission", { sessionId: "s1", toolCall: { toolCallId: "question_1", title: "Which one?" }, options })
  await until(() => !!run.last("permission") && !!run.last("question"))
  run.session.answerQuestion("t1", { "Which one?": "Allow" })
  run.session.answerPermission("question_1", "allow")
  run.session.answerPermission("gone", "allow")
  run.session.answerQuestion("gone", undefined)
  expect(run.last("permission")?.answered).toBeUndefined()
  expect(run.last("question")?.answered).toBeUndefined()
  expect(run.agent().written.filter((message) => !message.method)).toEqual([])
  run.session.close()
})

test("a request with no turn open still reaches the user, and the answer reaches the agent", async () => {
  const run = start()
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().endTurn()
  await until(() => !run.session.busy)
  const asked = run.agent().request("session/request_permission", { sessionId: "s1", toolCall: { toolCallId: "t1", title: "Run", kind: "execute" }, options: [{ optionId: "once", name: "Allow", kind: "allow_once" }] })
  await until(() => !!run.last("permission"))
  run.session.answerPermission("t1", "allow")
  expect(await asked).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
  expect(run.session.busy).toBe(false)
})

test("closes a session that never ran, and one whose turn has ended", async () => {
  start().session.close()
  const run = start()
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().endTurn()
  await until(() => !run.session.busy)
  run.session.close()
  await run.agent().process.exited
})

test("settings changed before the agent starts wait for its start", async () => {
  const run = start()
  await run.session.configure({ ...SETTINGS, effort: "high" })
  expect(run.agents[0]!.written).toEqual([])
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.agent().sent("session/set_config_option")).toEqual([{ sessionId: "s1", configId: "model", value: "claude-sonnet" }])
})

test("sets no option the session already runs, nor a thinking level the model does not offer", async () => {
  const run = start({ settings: { ...SETTINGS, model: "gemini-pro", effort: "medium" } })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.agent().sent("session/set_config_option")).toEqual([])
})

test("runs the agent's default model in place of one it no longer offers, and names it", async () => {
  const run = start({ settings: { ...SETTINGS, model: "gemini-retired", effort: undefined } })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.agent().sent("session/set_config_option")).toEqual([])
  expect(run.events.filter((event) => event.kind === "init")).toEqual([{ kind: "init", model: "Gemini Pro" }])
})

test("runs a session whose agent reports no settings", async () => {
  const run = start({}, { "session/new": () => ({ sessionId: "s1" }) })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.events.filter((event) => event.kind === "init")).toEqual([])
})

test("goes on when the agent answers a change of settings without them", async () => {
  const run = start({}, { "session/set_config_option": () => ({}) })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.events.filter((event) => event.kind === "init")).toEqual([{ kind: "init", model: "Gemini Pro" }])
})

test("names the model the agent reports it switched to", async () => {
  const run = start()
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  const before = run.events.length
  run.agent().update({ sessionUpdate: "config_option_update", configOptions: [{ ...FAKE_OPTIONS[0]!, currentValue: "gemini-pro" }] })
  await until(() => run.events.length > before)
  expect(run.events.slice(before)).toEqual([{ kind: "init", model: "Gemini Pro" }])
  expect(run.learned.at(-1)?.options[0]?.currentValue).toBe("gemini-pro")
})

test("fails a turn whose agent opens a session without an id", async () => {
  const run = start({}, { "session/new": () => ({}) })
  run.session.send("Hello")
  await until(() => !run.session.busy)
  expect(run.last("error")?.message).toBe("The agent opened a session without an id.")
  expect(run.ids).toEqual([])
})

test("a resumed session has heard of Comet's tools, so its first message goes without them", async () => {
  const run = start({ resume: "s1", tools: TOOLS })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.agent().sent("session/prompt")[0].prompt).toEqual([{ type: "text", text: "Hello" }])
})

test("a slash command goes without the tools' instructions, and the next message carries them", async () => {
  const run = start({ tools: TOOLS })
  run.session.send("/help")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.agent().sent("session/prompt")[0].prompt).toEqual([{ type: "text", text: "/help" }])
  run.agent().endTurn()
  await until(() => !run.session.busy)
  run.session.send("Fix the build")
  await until(() => run.agent().sent("session/prompt").length === 2)
  expect(run.agent().sent("session/prompt")[1].prompt[0].text).toContain(TOOLS.instructions)
})

test("ignores a stray line that is not a sign-in", async () => {
  const run = start()
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().print("Loading extensions…")
  run.agent().update(text("Hi"))
  await until(() => run.last("text")?.text === "Hi")
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.last("error")).toBeUndefined()
  expect(run.signedOut()).toBe(0)
})

test("a sign-in failure does not stay with the next turn", async () => {
  const run = start({}, { authenticate: () => new Promise(() => {}) })
  run.session.send("Hello")
  await until(() => run.agent().sent("authenticate").length === 1)
  run.agent().print(SIGN_IN_LINE)
  await until(() => !run.session.busy)
  run.agents.push(fakeAcpAgent())
  run.session.send("Again")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().failTurn("Internal error")
  await until(() => !run.session.busy)
  expect(run.last("error")?.message).toBe("Internal error")
  expect(run.signedOut()).toBe(1)
})

test("a prompt the agent refuses for a sign-in ends the process, and any other error keeps it", async () => {
  const run = start()
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().failTurn("Internal error")
  await until(() => !run.session.busy)
  run.session.send("Again")
  await until(() => run.agent().sent("session/prompt").length === 2)
  expect(run.agent().sent("initialize")).toHaveLength(1)

  let exited = false
  void run.agent().process.exited.then(() => (exited = true))
  run.agent().failTurn("Authentication required", -32000)
  await until(() => !run.session.busy)
  expect(run.last("error")?.message).toBe(SIGN_IN_TO_SEND)
  await until(() => exited)
})

test("a resume refused for a sign-in keeps the session, and asks for the sign-in", async () => {
  let lost = 0
  const run = start({ resume: "s1", onSessionLost: () => void lost++ }, { "session/resume": () => Promise.reject({ code: -32000, message: "Authentication required" }) })
  run.session.send("Hello")
  await until(() => !run.session.busy)
  expect(run.last("error")?.message).toBe(SIGN_IN_TO_SEND)
  expect(run.agent().sent("session/load")).toEqual([])
  expect(lost).toBe(0)
})

test("an ephemeral session still takes back a reply that only repeats the error", async () => {
  const run = start({ ephemeral: true }, {}, () => ({ message: "The model rejected the thread.", repeats: () => true }))
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update(text("! rejected"))
  await until(() => !!run.last("text"))
  const reply = run.last("text")!
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.events).toContainEqual({ kind: "items.remove", ids: [reply.id] })
})

const BACKGROUND: BackgroundWork = {
  outlivesPrompt: (call) => call.kind === "execute" && (call.rawInput as { IsDaemon?: boolean } | undefined)?.IsDaemon !== true,
  endsReply: (update) => update.sessionUpdate === "usage_update",
}

const command = (toolCallId: string, status: "pending" | "in_progress" | "completed" | "failed", IsDaemon = false): SessionUpdate => ({
  sessionUpdate: toolCallId.endsWith("-update") ? "tool_call_update" : "tool_call",
  toolCallId: toolCallId.replace(/-update$/, ""),
  title: "sleep 20",
  kind: "execute",
  status,
  rawInput: { command: "sleep 20 && echo DONE", IsDaemon },
})
const text = (chunk: string): SessionUpdate => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } })
const USAGE: SessionUpdate = { sessionUpdate: "usage_update", used: 10, size: 100 }

async function fakeTime(body: () => Promise<void>) {
  jest.useFakeTimers()
  try {
    await body()
  } finally {
    jest.useRealTimers()
  }
}

const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

async function heldTurn(check?: PromptCheck, answer = true) {
  const run = start({}, {}, check, BACKGROUND)
  run.session.send("Sleep, then tell me")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update(command("t1", "in_progress"))
  run.agent().update(text("STARTED"))
  run.agent().update(USAGE)
  if (!answer) return run
  run.agent().endTurn()
  await until(() => run.items().some((item) => item.type === "text" && item.done))
  return run
}

test("holds a turn while a command it runs past its prompt still runs, and ends it after the late reply", async () => {
  const run = await heldTurn()
  expect(run.session.busy).toBe(true)
  expect(run.last("result")).toBeUndefined()
  await fakeTime(async () => {
    run.agent().update(command("t1-update", "completed"))
    await flush()
    jest.advanceTimersByTime(REPLY_LIMIT_MS - 1)
    expect(run.session.busy).toBe(true)
    run.agent().update(USAGE)
    run.agent().update(command("t2", "in_progress"))
    run.agent().update(command("t2-update", "completed"))
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
    expect(run.session.busy).toBe(true)
    run.agent().update(text("DONE"))
    run.agent().update(USAGE)
    await flush()
    jest.advanceTimersByTime(SETTLE_MS - 1)
    expect(run.session.busy).toBe(true)
    jest.advanceTimersByTime(1)
  })
  expect(run.session.busy).toBe(false)
  expect(run.items().filter((item) => item.type === "user")).toHaveLength(1)
  expect(run.items().filter((item) => item.type === "text" && item.done).map((item) => item.type === "text" && item.text)).toEqual(["STARTED", "DONE"])
  expect(run.last("result")).toMatchObject({ isError: false })
  expect(run.events.filter((event) => event.kind === "status")).toEqual([
    { kind: "status", busy: true },
    { kind: "status", busy: false },
  ])
  expect((await run.threads.history("/repo", "s1")).map((item) => item.type)).toEqual(["user", "tool", "text", "tool", "text", "result"])
})

test("the replies a held turn makes after its prompt stay apart, though only the end of a command comes between", async () => {
  const run = await heldTurn(undefined, false)
  run.agent().update(command("t2", "in_progress"))
  run.agent().endTurn()
  await until(() => run.items().some((item) => item.type === "text" && item.done))
  run.agent().update(command("t1-update", "completed"))
  for (const update of [text("First"), text(" done."), USAGE, command("t2-update", "completed"), text("Second done."), USAGE]) run.agent().update(update)
  await until(() => run.items().some((item) => item.type === "text" && item.text === "Second done."))
  expect(run.items().flatMap((item) => (item.type === "text" && item.done ? [item.text] : []))).toEqual(["STARTED", "First done."])
  run.session.close()
})

test("ends a turn whose prompt answers while only a daemon runs", async () => {
  const run = start({}, {}, undefined, BACKGROUND)
  run.session.send("Start the server")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update(command("t1", "in_progress", true))
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.last("result")).toMatchObject({ isError: false })
})

test("checks a held turn's late reply once it ends, and fails it when the check finds an error", async () => {
  let checks = 0
  const run = await heldTurn(() => (++checks === 2 ? { message: "Quota reached." } : undefined))
  await fakeTime(async () => {
    run.agent().update(command("t1-update", "completed"))
    run.agent().update(text("Partly done."))
    run.agent().update(USAGE)
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
  })
  expect(checks).toBe(2)
  expect(run.last("error")?.message).toBe("Quota reached.")
  expect(run.last("result")).toMatchObject({ isError: true })
})

test("a held turn's late reply that hits an error that may pass goes on once, checked against the whole turn", async () => {
  const passing = { message: "Not found.", resumeWith: "continue" }
  const first: PromptCheck = () => undefined
  const turns: (PromptCheck | undefined)[] = []
  let late = 0
  const run = start({}, {}, undefined, BACKGROUND, undefined, {
    watchPrompt: (_id, turn) => {
      turns.push(turn)
      return turns.length === 1 ? first : () => (++late === 1 ? passing : undefined)
    },
  })
  run.session.send("Sleep, then tell me")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update(command("t1", "in_progress"))
  run.agent().update(USAGE)
  run.agent().endTurn()
  await until(() => turns.length === 2)
  expect(turns).toEqual([undefined, first])
  await fakeTime(async () => {
    run.agent().update(command("t1-update", "completed"))
    run.agent().update(text("! Not found."))
    run.agent().update(USAGE)
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
    await flush()
  })
  expect(run.agent().sent("session/prompt")[1]).toEqual({ sessionId: "s1", prompt: [{ type: "text", text: "continue" }] })
  expect(run.last("notice")).toMatchObject({ text: "Not found.\nComet asked the agent to go on.", warning: true })
  expect(run.session.busy).toBe(true)
  run.agent().update(text("Done."))
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.last("result")).toMatchObject({ isError: false })
})

test("stops a held turn: cancels the command, and ends as stopped once the agent is quiet", async () => {
  const run = await heldTurn()
  await fakeTime(async () => {
    await run.session.interrupt()
    expect(run.agent().sent("session/cancel")).toEqual([{ sessionId: "s1" }])
    expect(run.session.busy).toBe(true)
    run.agent().update(command("t1-update", "failed"))
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
  })
  expect(run.session.busy).toBe(false)
  expect(run.last("result")).toMatchObject({ isError: false, stopped: true })

  run.agent().update(command("t1-update", "failed"))
  await until(() => run.events.at(-1)?.kind === "item")
  expect(run.session.busy).toBe(false)
})

test("fails a held turn when the agent's process exits, and ends its open calls as unfinished", async () => {
  const run = await heldTurn()
  run.agent().die("crashed", 2)
  await until(() => !run.session.busy)
  expect(run.last("error")?.message).toBe("The fake agent exited with code 2.\n\ncrashed")
  expect(run.items().findLast((item) => item.type === "tool" && item.id === "t1")).toMatchObject({ result: unfinishedResult("failed") })
})

test("ends a held turn whose command stays quiet past the limit", async () => {
  const run = await heldTurn(undefined, false)
  await fakeTime(async () => {
    run.agent().endTurn()
    await flush()
    jest.advanceTimersByTime(HOLD_LIMIT_MS - 1)
    expect(run.session.busy).toBe(true)
    jest.advanceTimersByTime(1)
  })
  expect(run.session.busy).toBe(false)
  expect(run.last("result")).toMatchObject({ isError: false })
})

test("opens a turn the agent starts itself, and ends it once its reply ends", async () => {
  const run = start({}, {}, undefined, BACKGROUND)
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().endTurn()
  await until(() => !run.session.busy)
  const before = run.events.length

  await fakeTime(async () => {
    run.agent().update(text("A wake fired."))
    await flush()
    expect(run.session.busy).toBe(true)
    run.agent().update(USAGE)
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
  })
  const events = run.events.slice(before)
  const opener = events.find((event) => event.kind === "item" && event.item.type === "user")
  expect(opener).toMatchObject({ item: { text: "The agent started a turn on its own.", selfStarted: true } })
  const id = opener?.kind === "item" ? opener.item.id : ""
  expect(events.filter((event) => event.kind === "status")).toEqual([
    { kind: "status", busy: true },
    { kind: "status", busy: false },
  ])
  expect(run.last("text")).toMatchObject({ text: "A wake fired.", done: true })
  expect(run.last("result")).toMatchObject({ id: `result:${id}`, isError: false })
  expect((await run.threads.history("/repo", "s1")).map((item) => item.type)).toEqual(["user", "result", "user", "text", "result"])
})

test("a permission request with no turn open waits in a turn the agent starts itself", async () => {
  const run = start({}, {}, undefined, BACKGROUND)
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().endTurn()
  await until(() => !run.session.busy)

  let allowed: Promise<unknown> = Promise.resolve()
  await fakeTime(async () => {
    run.agent().update(command("t2-update", "pending"))
    allowed = run.agent().request("session/request_permission", {
      sessionId: "s1",
      toolCall: { toolCallId: "t2", title: "echo AFTER", kind: "execute", rawInput: { command: "echo AFTER" } },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    })
    await flush()
    expect(run.session.busy).toBe(true)
    jest.advanceTimersByTime(HOLD_LIMIT_MS)
    expect(run.session.busy).toBe(true)
    run.session.answerPermission("t2", "allow")
    await flush()
    run.agent().update(command("t2-update", "completed"))
    run.agent().update(text("WRITTEN"))
    run.agent().update(USAGE)
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
  })
  expect(await allowed).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
  expect(run.session.busy).toBe(false)
  expect(run.last("result")).toMatchObject({ isError: false })
})

test("leaves an agent that does not work past its prompt as it was: no turn opens by itself", async () => {
  const run = start()
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().endTurn()
  await until(() => !run.session.busy)
  run.agent().update(text("Stray"))
  await until(() => run.last("text")?.text === "Stray")
  expect(run.session.busy).toBe(false)
  expect(run.items().map((item) => item.type)).toEqual(["user", "result", "text"])
  expect((await run.threads.history("/repo", "s1")).map((item) => item.type)).toEqual(["user", "result", "text"])
})

test("ends a reply whose end the agent never marks, once it has been quiet past the limit", async () => {
  const run = await heldTurn()
  await fakeTime(async () => {
    run.agent().update(command("t1-update", "completed"))
    run.agent().update(text("DONE"))
    await flush()
    jest.advanceTimersByTime(REPLY_LIMIT_MS - 1)
    expect(run.session.busy).toBe(true)
    jest.advanceTimersByTime(1)
  })
  expect(run.session.busy).toBe(false)
  expect(run.last("text")).toMatchObject({ text: "DONE", done: true })
})

test("keeps a turn open while the agent has a reply queued, so the reply lands in the same turn, and waits for it no longer than an open reply", async () => {
  let queued = true
  const asked: string[] = []
  const pending: BackgroundWork = { ...BACKGROUND, pendingReply: (id) => (asked.push(id), queued) }
  const run = start({}, {}, undefined, pending)
  run.session.send("Sleep twice, then tell me")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update(command("t1", "in_progress"))
  run.agent().update(USAGE)
  run.agent().endTurn()
  await until(() => run.items().some((item) => item.type === "tool"))
  await fakeTime(async () => {
    run.agent().update(command("t1-update", "completed"))
    run.agent().update(text("First done."))
    run.agent().update(USAGE)
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
    expect(run.session.busy).toBe(true)
    expect(asked.at(-1)).toBe("s1")
    run.agent().update(text("Second done."))
    run.agent().update(USAGE)
    queued = false
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
  })
  expect(run.session.busy).toBe(false)
  expect(run.items().filter((item) => item.type === "result")).toHaveLength(1)
  expect(run.items().filter((item) => item.type === "user")).toHaveLength(1)

  queued = true
  run.session.send("Again")
  await until(() => run.agent().sent("session/prompt").length === 2)
  await fakeTime(async () => {
    run.agent().update(text("Done."))
    run.agent().update(USAGE)
    run.agent().endTurn()
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
    expect(run.session.busy).toBe(true)
    jest.advanceTimersByTime(REPLY_LIMIT_MS - 1)
    expect(run.session.busy).toBe(true)
    jest.advanceTimersByTime(1)
  })
  expect(run.session.busy).toBe(false)
})

test("holds a turn while subagents the agent started in it still work, though their call has ended, and no longer than a quiet call", async () => {
  let atWork = true
  const asked: string[] = []
  const children: BackgroundWork = { ...BACKGROUND, startsChildren: (call) => call.title === "Run invoke_subagent", childrenAtWork: (id) => (asked.push(id), atWork) }
  const run = start({}, {}, undefined, children)
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update(text("Hi."))
  run.agent().update(USAGE)
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(asked).toEqual([])

  const launch = (status: "in_progress" | "completed", toolCallId = "sub1"): SessionUpdate => ({ sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update", toolCallId, title: "Run invoke_subagent", kind: "other", status })
  run.session.send("Ask a subagent")
  await until(() => run.agent().sent("session/prompt").length === 2)
  run.agent().update(launch("in_progress"))
  run.agent().update(launch("completed"))
  run.agent().update(text("Started a subagent."))
  run.agent().update(USAGE)
  await until(() => run.items().some((item) => item.type === "tool"))
  await fakeTime(async () => {
    run.agent().endTurn()
    await flush()
    jest.advanceTimersByTime(REPLY_LIMIT_MS)
    expect(run.session.busy).toBe(true)
    expect(asked.at(-1)).toBe("s1")
    atWork = false
    jest.advanceTimersByTime(CHILD_POLL_MS + SETTLE_MS)
  })
  expect(run.session.busy).toBe(false)
  expect(run.last("result")).toMatchObject({ isError: false })

  atWork = true
  run.session.send("Ask another")
  await until(() => run.agent().sent("session/prompt").length === 3)
  run.agent().update(launch("in_progress", "sub2"))
  run.agent().update(launch("completed", "sub2"))
  await until(() => run.items().some((item) => item.type === "tool" && item.id.includes("sub2")))
  await fakeTime(async () => {
    run.agent().endTurn()
    await flush()
    jest.advanceTimersByTime(HOLD_LIMIT_MS - CHILD_POLL_MS)
    expect(run.session.busy).toBe(true)
    jest.advanceTimersByTime(CHILD_POLL_MS)
  })
  expect(run.session.busy).toBe(false)
})

test("checks a turn the agent starts itself, as it checks a prompt", async () => {
  let checks = 0
  const run = start({}, {}, () => (++checks === 2 ? { message: "Quota reached." } : undefined), BACKGROUND)
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.last("error")).toBeUndefined()

  await fakeTime(async () => {
    run.agent().update(text("Quota reached."))
    run.agent().update(USAGE)
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
  })
  expect(checks).toBe(2)
  expect(run.last("error")?.message).toBe("Quota reached.")
  expect(run.last("result")).toMatchObject({ isError: true })
})

test("stops a turn the agent started itself, and the agent's note on the stop opens no other turn", async () => {
  const run = start({}, {}, undefined, BACKGROUND)
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().endTurn()
  await until(() => !run.session.busy)
  const before = run.events.length

  await fakeTime(async () => {
    run.agent().update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Writing a story." } })
    await flush()
    await run.session.interrupt()
    run.agent().update(USAGE)
    run.agent().update(text("\n⚠ The stream was interrupted. Please continue the task you were working on.\n"))
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
  })
  const events = run.events.slice(before)
  expect(run.agent().sent("session/cancel")).toEqual([{ sessionId: "s1" }])
  expect(events.filter((event) => event.kind === "item" && event.item.type === "user")).toHaveLength(1)
  expect(events.filter((event) => event.kind === "status")).toEqual([
    { kind: "status", busy: true },
    { kind: "status", busy: false },
  ])
  expect(run.last("result")).toMatchObject({ isError: false, stopped: true })
})

const MINUTE_MS = 60_000
const SILENCE_MS = 15 * MINUTE_MS
const land = async () => {
  for (let i = 0; i < 20; i++) await flush()
}
const silence = (replied: boolean): SilenceWatch => ({ limitMs: SILENCE_MS, watchReply: () => () => replied })

async function silentPrompt(replied: boolean, body: (run: ReturnType<typeof start>, wait: (ms: number) => Promise<void>) => Promise<void>, check?: PromptCheck) {
  await fakeTime(async () => {
    const run = start({}, {}, check, BACKGROUND, silence(replied))
    run.session.send("Hello")
    await land()
    expect(run.agent().sent("session/prompt")).toHaveLength(1)
    run.agent().update(text("The README describes Comet."))
    await land()
    await body(run, async (ms) => {
      jest.advanceTimersByTime(ms)
      await land()
    })
  })
}

test("ends a silent prompt whose reply is finished as completed, and the next message starts the agent again", async () => {
  await silentPrompt(true, async (run, wait) => {
    await wait(SILENCE_MS - 1)
    expect(run.session.busy).toBe(true)
    await wait(1)
    expect(run.session.busy).toBe(false)
    expect(run.last("text")).toMatchObject({ text: "The README describes Comet.", done: true })
    expect(run.last("error")).toBeUndefined()
    expect(run.items().filter((item) => item.type === "result")).toEqual([expect.objectContaining({ isError: false })])
    expect(run.last("result")?.stopped).toBeUndefined()
    run.agents.push(fakeAcpAgent())
    run.session.send("Again")
    await land()
    expect(run.agent().sent("session/resume")).toHaveLength(1)
    expect(run.agent().sent("session/prompt")).toHaveLength(1)
  })
})

test("fails a silent prompt with no finished reply, with the error the agent logged when there is one", async () => {
  await silentPrompt(false, async (run, wait) => {
    await wait(SILENCE_MS)
    expect(run.items().filter((item) => item.type === "error")).toEqual([expect.objectContaining({ message: "The agent sent nothing for 15 minutes, so Comet stopped it. The next message starts it again." })])
    expect(run.last("result")).toMatchObject({ isError: true })
  })
  await silentPrompt(true, async (run, wait) => {
    await wait(SILENCE_MS)
    expect(run.last("error")).toMatchObject({ message: "Quota reached." })
  }, () => ({ message: "Quota reached." }))
})

test("any update starts a silent prompt's wait again", async () => {
  await silentPrompt(false, async (run, wait) => {
    for (const update of [text(" More."), USAGE]) {
      await wait(SILENCE_MS - 1)
      run.agent().update(update)
      await land()
    }
    await wait(SILENCE_MS - 1)
    expect(run.session.busy).toBe(true)
    await wait(1)
    expect(run.session.busy).toBe(false)
  })
})

test.each(["pending", "in_progress"] as const)("a prompt with a %s call is not silent, however long the call takes", async (status) => {
  await silentPrompt(false, async (run, wait) => {
    run.agent().update(command("t1", status))
    await land()
    await wait(4 * SILENCE_MS)
    expect(run.session.busy).toBe(true)
    run.agent().update(command("t1-update", "completed"))
    await land()
    await wait(SILENCE_MS - 1)
    expect(run.session.busy).toBe(true)
    await wait(1)
    expect(run.session.busy).toBe(false)
  })
})

test("a prompt whose request waits for the user is not silent, and the wait starts once it is answered", async () => {
  await silentPrompt(false, async (run, wait) => {
    void run.agent().request("session/request_permission", { sessionId: "s1", toolCall: { toolCallId: "p1", title: "Edit", kind: "edit" }, options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }] })
    await land()
    await wait(4 * SILENCE_MS + MINUTE_MS / 2)
    expect(run.session.busy).toBe(true)
    run.session.answerPermission(run.last("permission")!.requestId, "allow")
    await land()
    await wait(SILENCE_MS - 1)
    expect(run.session.busy).toBe(true)
    await wait(1)
    expect(run.session.busy).toBe(false)
  })
})

test("a call an earlier turn left open does not keep a silent prompt open", async () => {
  await silentPrompt(false, async (run, wait) => {
    run.agent().update(command("server", "in_progress", true))
    run.agent().endTurn()
    await land()
    expect(run.session.busy).toBe(false)
    run.session.send("Again")
    await land()
    await wait(SILENCE_MS)
    expect(run.session.busy).toBe(false)
    expect(run.items().findLast((item) => item.type === "tool" && item.id === "server")).toMatchObject({ result: unfinishedResult("failed") })
  })
})

test("time the Mac slept is not silence", async () => {
  await silentPrompt(false, async (run, wait) => {
    await wait(14.5 * MINUTE_MS)
    setSystemTime(Date.now() + 60 * MINUTE_MS)
    await wait(MINUTE_MS / 2)
    expect(run.session.busy).toBe(true)
    await wait(SILENCE_MS)
    expect(run.session.busy).toBe(false)
  })
  setSystemTime()
})

test("leaves a silent prompt the user is stopping to the stop, and an agent with no such limit alone", async () => {
  await silentPrompt(false, async (run, wait) => {
    void run.session.interrupt()
    await wait(2 * SILENCE_MS)
    expect(run.session.busy).toBe(true)
    expect(run.session.forceStop()).toBe(true)
    expect(run.session.busy).toBe(false)
    expect(run.last("result")).toMatchObject({ isError: false, stopped: true })
  })
  await fakeTime(async () => {
    const run = start()
    run.session.send("Hello")
    await land()
    jest.advanceTimersByTime(4 * SILENCE_MS)
    await land()
    expect(run.session.busy).toBe(true)
  })
})

test("a request in a held turn holds it however long the user takes", async () => {
  const run = await heldTurn()
  let allowed: Promise<unknown> = Promise.resolve()
  await fakeTime(async () => {
    run.agent().update(text("Editing."))
    await flush()
    allowed = run.agent().request("session/request_permission", { sessionId: "s1", toolCall: { toolCallId: "t2", title: "Edit", kind: "edit" }, options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }] })
    await flush()
    jest.advanceTimersByTime(2 * HOLD_LIMIT_MS)
    expect(run.session.busy).toBe(true)
    run.session.answerPermission("t2", "allow")
    await flush()
    run.agent().update(command("t1-update", "completed"))
    run.agent().update(text("Edited."))
    run.agent().update(USAGE)
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
  })
  expect(await allowed).toEqual({ outcome: { outcome: "selected", optionId: "ok" } })
  expect(run.session.busy).toBe(false)
})

test("an answered request in a turn the agent started waits for the reply, and ends the turn if none comes", async () => {
  const run = start({}, {}, undefined, BACKGROUND)
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().endTurn()
  await until(() => !run.session.busy)
  await fakeTime(async () => {
    void run.agent().request("session/request_permission", { sessionId: "s1", toolCall: { toolCallId: "t2", title: "Edit", kind: "edit" }, options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }] })
    await flush()
    run.session.answerPermission("t2", "allow")
    jest.advanceTimersByTime(REPLY_LIMIT_MS - 1)
    expect(run.session.busy).toBe(true)
    jest.advanceTimersByTime(1)
  })
  expect(run.session.busy).toBe(false)
  expect(run.last("result")).toMatchObject({ isError: false })
})

const ASKED_CALL = "3c0da282-a0aa-4590-9f31-45ea724f1d5a:call_7", CHILD_COMMAND = "echo comet-out"
const childCall = (status: "pending" | "failed" | "completed"): SessionUpdate => ({ sessionUpdate: status === "pending" ? "tool_call" : "tool_call_update", toolCallId: ASKED_CALL, title: CHILD_COMMAND, kind: "execute", status, rawInput: { command: CHILD_COMMAND } })
const askFor = (run: ReturnType<typeof start>, toolCallId: string, detail = CHILD_COMMAND) =>
  run.agent().request("session/request_permission", { sessionId: "s1", toolCall: { toolCallId, title: detail, kind: "execute", rawInput: { command: detail } }, options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }] })
const childAsks = (run: ReturnType<typeof start>) => { run.agent().update(childCall("pending")); return askFor(run, ASKED_CALL) }
const NOTICE = { type: "notice", id: `expired:${ASKED_CALL}`, text: `Antigravity stopped waiting for your approval, so it skipped this: ${CHILD_COMMAND}`, warning: true } as const

test("a subagent's call that asks for approval shows its request and no step, and a stop leaves no failed step for it", async () => {
  const run = await heldTurn()
  const asked = childAsks(run)
  await until(() => run.last("permission") !== undefined)
  expect(run.last("permission")).toMatchObject({ requestId: ASKED_CALL, detail: CHILD_COMMAND })
  await run.session.interrupt()
  expect(await asked).toEqual({ outcome: { outcome: "cancelled" } })
  run.agent().update(childCall("failed"))
  await until(() => !run.session.busy, SETTLE_MS * 2)
  expect(run.items().flatMap((item) => (item.type === "tool" ? [item.id] : []))).toEqual(["t1", "t1"])
  expect(run.last("notice")).toBeUndefined()
})

test("a subagent's call opens no turn, is no command of the thread, and leaves the reply and a waiting steer as they were", async () => {
  const run = start({}, {}, undefined, { ...BACKGROUND, runsOn: (call) => call.kind === "execute" })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update(text("One "))
  await until(() => run.last("text") !== undefined)
  run.session.steer!("And this")
  await until(() => run.agent().sent("session/prompt").length === 2)
  run.agent().update(USAGE)
  void childAsks(run)
  await until(() => run.last("permission") !== undefined)
  run.session.answerPermission(ASKED_CALL, "allow")
  run.agent().update({ ...childCall("pending"), status: "in_progress" } as SessionUpdate)
  await land()
  expect(userMessages(run.items()).at(-1)?.waiting).toBe(true)
  run.agent().update(text("reply"))
  await until(() => !userMessages(run.items()).at(-1)?.waiting)
  run.agent().endTurn("end_turn", 0)
  run.agent().endTurn()
  await until(() => !run.session.busy)
  const before = run.events.length
  run.agent().update(childCall("pending"))
  run.agent().update({ ...childCall("pending"), status: "in_progress" } as SessionUpdate)
  await land()
  expect(run.events.slice(before)).toEqual([])
  expect(run.events.some((event) => event.kind === "background")).toBe(false)
})

test("a request ends when agy ends its call, says so when the call failed, and a late answer changes nothing", async () => {
  const run = await heldTurn(undefined, false)
  const asked = childAsks(run)
  await until(() => run.last("permission") !== undefined)
  run.agent().update(childCall("failed"))
  await until(() => run.last("notice") !== undefined)
  expect(run.last("permission")).toMatchObject({ requestId: ASKED_CALL, answered: true })
  expect(run.last("notice")).toEqual(NOTICE)
  expect(run.session.refusesSteers).toBe(false)
  const { length } = run.events, replies = run.agent().written.length
  run.session.answerPermission(ASKED_CALL, "cancel")
  await land()
  expect([run.events.length, run.agent().written.length, run.session.busy]).toEqual([length, replies, true])
  expect(await asked).toEqual({ outcome: { outcome: "cancelled" } })

  const own = askFor(run, "t2")
  await until(() => run.last("permission")?.requestId === "t2")
  run.agent().update(command("t2-update", "completed"))
  expect(await own).toEqual({ outcome: { outcome: "cancelled" } })
  void run.agent().request("session/request_permission", { sessionId: "s1", toolCall: { toolCallId: "question_1", title: "Which one?" }, options: [{ optionId: "a", name: "A", kind: "allow_once" }] })
  await until(() => run.last("question") !== undefined)
  run.agent().update({ sessionUpdate: "tool_call_update", toolCallId: "question_1", status: "failed" })
  await until(() => run.last("question")?.answered === true)
  expect(run.items().flatMap((item) => (item.type === "notice" ? [item.text] : []))).toEqual([NOTICE.text, "Antigravity stopped waiting for your answer to its question."])
  run.session.close()
})

test("a request that runs out in a held turn lets the turn end", async () => {
  const run = await heldTurn()
  await fakeTime(async () => {
    run.agent().update(command("t1-update", "completed"))
    run.agent().update(text("Waiting."))
    run.agent().update(USAGE)
    void childAsks(run)
    await flush()
    jest.advanceTimersByTime(HOLD_LIMIT_MS)
    expect(run.session.busy).toBe(true)
    run.agent().update(childCall("failed"))
    run.agent().update(text("It timed out."))
    run.agent().update(USAGE)
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
  })
  expect(run.session.busy).toBe(false)
})

test("a subagent's open request holds the turn when the prompt answers, also when Comet knows of no subagent at work", async () => {
  const run = start({}, {}, undefined, BACKGROUND)
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  const asked = childAsks(run)
  await until(() => run.last("permission") !== undefined)
  await fakeTime(async () => {
    run.agent().endTurn()
    await flush()
    jest.advanceTimersByTime(HOLD_LIMIT_MS)
    expect(run.session.busy).toBe(true)
    run.session.answerPermission(ASKED_CALL, "allow")
    run.agent().update(text("Done."))
    run.agent().update(USAGE)
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
  })
  expect(await asked).toEqual({ outcome: { outcome: "selected", optionId: "ok" } })
  expect(run.session.busy).toBe(false)
})

const settledBy = [
  ["the user answers", (run: ReturnType<typeof start>) => run.session.answerPermission(ASKED_CALL, "allow")],
  ["agy ends", (run: ReturnType<typeof start>) => run.agent().update(childCall("failed"))],
] as const

test.each(settledBy)("a subagent's request that %s opens no reply of the parent: the turn ends once it settles when no subagent is known to work", async (_, settle) => {
  const run = start({}, {}, undefined, BACKGROUND)
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update(USAGE)
  void childAsks(run)
  await until(() => run.last("permission") !== undefined)
  await fakeTime(async () => {
    run.agent().endTurn()
    await flush()
    jest.advanceTimersByTime(HOLD_LIMIT_MS)
    expect(run.session.busy).toBe(true)
    settle(run)
    await flush()
    jest.advanceTimersByTime(SETTLE_MS - 1)
    expect(run.session.busy).toBe(true)
    jest.advanceTimersByTime(1)
  })
  expect(run.session.busy).toBe(false)
  expect(run.last("result")).toMatchObject({ isError: false })
})

test.each(settledBy)("after a subagent's request that %s, the turn waits on while a subagent works, and a new message starts a turn of its own", async (_, settle) => {
  let atWork = true
  const run = start({}, {}, undefined, { ...BACKGROUND, startsChildren: (call) => call.title === "Run invoke_subagent", childrenAtWork: () => atWork })
  run.session.send("Ask a subagent")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "tool_call", toolCallId: "sub1", title: "Run invoke_subagent", kind: "other", status: "completed" })
  run.agent().update(USAGE)
  void childAsks(run)
  await until(() => run.last("permission") !== undefined)
  const results = () => run.items().filter((item) => item.type === "result").length
  await fakeTime(async () => {
    run.agent().endTurn()
    await flush()
    settle(run)
    await flush()
    jest.advanceTimersByTime(SETTLE_MS + CHILD_POLL_MS)
    expect([run.session.busy, results()]).toEqual([true, 0])
    run.session.steer!("And now?")
    await flush()
    expect([run.agent().sent("session/prompt").length, results()]).toEqual([2, 1])
    expect(userMessages(run.items()).map((message) => message?.steered)).toEqual([false, false])
    run.agent().update(text("Still working."))
    run.agent().update(USAGE)
    run.agent().endTurn()
    await flush()
    atWork = false
    jest.advanceTimersByTime(CHILD_POLL_MS + SETTLE_MS)
  })
  expect(run.session.busy).toBe(false)
})

test("a prompt is not silent while a subagent's call runs, and the wait starts once it ends", async () => {
  await silentPrompt(false, async (run, wait) => {
    run.agent().update({ ...childCall("pending"), status: "in_progress" } as SessionUpdate)
    await land()
    await wait(4 * SILENCE_MS + MINUTE_MS / 2)
    expect(run.session.busy).toBe(true)
    run.agent().update(childCall("completed"))
    await land()
    await wait(SILENCE_MS - 1)
    expect(run.session.busy).toBe(true)
    await wait(1)
    expect(run.session.busy).toBe(false)
  })
})

test.each([
  ["the check finds a failure", "end_turn", "Quota reached."],
  ["the turn stopped on refusal", "refusal", "The agent refused this request. Its next turn won't include this message or its reply."],
])("a prompt that answers while a command runs ends its turn at once when %s", async (_, stopReason, message) => {
  const run = await heldTurn(stopReason === "end_turn" ? () => ({ message }) : undefined, false)
  await fakeTime(async () => {
    run.agent().endTurn(stopReason)
    await flush()
  })
  expect(run.session.busy).toBe(false)
  expect(run.items().filter((item) => item.type === "error").map((item) => item.type === "error" && item.message)).toEqual([message])
  expect(run.last("result")).toMatchObject({ isError: true })
})

test("a prompt that answers as cancelled while a command runs, with no stop asked, ends its turn as stopped once the agent has not exited", async () => {
  const run = await heldTurn(undefined, false)
  await fakeTime(async () => {
    run.agent().endTurn("cancelled")
    await flush()
    jest.advanceTimersByTime(CANCEL_EXIT_GRACE_MS - 1)
    expect(run.session.busy).toBe(true)
    jest.advanceTimersByTime(1)
  })
  expect(run.session.busy).toBe(false)
  expect(run.last("result")).toMatchObject({ isError: false, stopped: true })
  expect(run.items().findLast((item) => item.type === "tool" && item.id === "t1")).toMatchObject({ result: unfinishedResult("stopped") })
})

test("a prompt that answers as cancelled with no stop asked fails its turn with the exit that follows", async () => {
  await fakeTime(async () => {
    const run = start()
    run.session.send("Hello")
    await land()
    run.agent().update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Run", kind: "execute", status: "in_progress", rawInput: { command: "npm test" } })
    await flush()
    run.agent().endTurn("cancelled")
    await flush()
    expect(run.session.busy).toBe(true)
    run.agent().die("shutting down", 1)
    await land()
    expect(run.session.busy).toBe(false)
    expect(run.last("error")?.message).toBe("The fake agent exited with code 1.\n\nshutting down")
    expect(run.last("result")).toBeUndefined()
    expect(run.items().findLast((item) => item.type === "tool" && item.id === "t1")).toMatchObject({ result: unfinishedResult("failed") })
    jest.advanceTimersByTime(CANCEL_EXIT_GRACE_MS)
    expect(run.last("result")).toBeUndefined()
  })
})

test("does not check a held turn the user stopped", async () => {
  let checks = 0
  const run = await heldTurn(() => (++checks > 1 ? { message: "Quota reached." } : undefined))
  await fakeTime(async () => {
    await run.session.interrupt()
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
  })
  expect(run.session.busy).toBe(false)
  expect(checks).toBe(1)
  expect(run.last("error")).toBeUndefined()
  expect(run.last("result")).toMatchObject({ stopped: true })
})

function userMessages(items: readonly ThreadItem[]) {
  const latest = new Map<string, ThreadItem>()
  for (const item of items) if (item.type === "user") latest.set(item.id, item)
  return [...latest.values()].map((item) => (item.type === "user" ? { text: item.text, steered: !!item.steered, waiting: !!item.waiting } : undefined))
}

test("steers a message into a running prompt: the first prompt's answer does not end the turn, and the reply under way stays above it", async () => {
  const run = start({}, {}, undefined, BACKGROUND)
  run.session.send("Fix the build")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update(text("Looking"))
  await until(() => run.items().some((item) => item.type === "text"))
  expect(run.session.refusesSteers).toBe(false)
  run.session.steer!("Also add a test")
  await until(() => run.agent().sent("session/prompt").length === 2)
  expect(run.agent().sent("session/prompt")[1]).toEqual({ sessionId: "s1", prompt: [{ type: "text", text: "Also add a test" }] })
  expect(userMessages(run.items())).toEqual([
    { text: "Fix the build", steered: false, waiting: false },
    { text: "Also add a test", steered: true, waiting: true },
  ])
  run.agent().endTurn("end_turn", 0)
  run.agent().update(text(" at it."))
  run.agent().update(USAGE)
  await flush()
  expect(run.session.busy).toBe(true)
  expect(userMessages(run.items())[1]?.waiting).toBe(true)
  run.agent().update(text("Added one."))
  await until(() => !userMessages(run.items())[1]?.waiting)
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect((await run.threads.history("/repo", "s1")).map((item) => (item.type === "text" ? item.text : item.type))).toEqual(["user", "Looking at it.", "user", "Added one.", "result"])
  expect(run.items().filter((item) => item.type === "result")).toHaveLength(1)
  expect(run.agent().sent("session/cancel")).toEqual([])
})

test("a steer sent while a reply runs a tool call moves below that reply once it ends, as T3 Code orders it", async () => {
  const run = start({}, {}, undefined, BACKGROUND)
  run.session.send("Fix the build")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update(text("Looking."))
  await until(() => run.items().some((item) => item.type === "text"))
  run.session.steer!("Also add a test")
  await until(() => run.agent().sent("session/prompt").length === 2)
  run.agent().update(command("t1", "in_progress"))
  run.agent().update(command("t1-update", "completed"))
  run.agent().update(USAGE)
  await flush()
  const order = () => [...new Map(run.items().map((item) => [item.id, item])).values()]
  const shown: string[] = []
  for (const event of run.events) {
    if (event.kind === "items.remove") for (const id of event.ids) shown.splice(shown.indexOf(id), 1)
    if (event.kind === "item" && !shown.includes(event.item.id)) shown.push(event.item.id)
  }
  const types = (ids: readonly string[]) => ids.map((id) => order().find((item) => item.id === id)!.type)
  expect(types(shown)).toEqual(["user", "text", "tool", "user"])
  expect(userMessages(run.items())[1]?.waiting).toBe(true)
  run.agent().endTurn("end_turn", 0)
  run.agent().update(text("Added one."))
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect((await run.threads.history("/repo", "s1")).map((item) => (item.type === "text" ? item.text : item.type))).toEqual(["user", "Looking.", "tool", "user", "Added one.", "result"])
})

test("a message to a turn held only by a background command starts a new turn: the command keeps running, and holds the new turn past its answer", async () => {
  const run = await heldTurn()
  await fakeTime(async () => {
    run.agent().update(command("t1-update", "in_progress"))
    await flush()
    run.session.steer!("How is it going?")
    await flush()
    expect(run.agent().sent("session/prompt")).toHaveLength(2)
    expect(run.items().filter((item) => item.type === "result")).toHaveLength(1)
    expect(run.last("tool")).toMatchObject({ id: "t1" })
    expect(run.last("tool")).not.toHaveProperty("result")
    expect(run.session.busy).toBe(true)
    run.agent().update(text("Still sleeping."))
    run.agent().update(USAGE)
    await flush()
    expect(userMessages(run.items())[1]).toEqual({ text: "How is it going?", steered: false, waiting: false })
    run.agent().endTurn()
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
    expect(run.session.busy).toBe(true)
    run.agent().update(command("t1-update", "completed"))
    run.agent().update(text("DONE"))
    run.agent().update(USAGE)
    await flush()
    jest.advanceTimersByTime(SETTLE_MS)
  })
  expect(run.session.busy).toBe(false)
  expect(run.agent().sent("session/cancel")).toEqual([])
  expect(run.items().filter((item) => item.type === "text" && item.done).map((item) => item.type === "text" && item.text)).toEqual(["STARTED", "Still sleeping.", "DONE"])
  expect(run.items().filter((item) => item.type === "result").map((item) => item.type === "result" && item.isError)).toEqual([false, false])
  expect((await run.threads.history("/repo", "s1")).map((item) => item.type)).toEqual(["user", "tool", "text", "result", "user", "text", "text", "result"])
})

test("a message to a turn held only by subagents starts a new turn that waits on them, through a second hand-over, until they finish", async () => {
  let atWork = true
  const children: BackgroundWork = { ...BACKGROUND, startsChildren: (call) => call.title === "Run invoke_subagent", childrenAtWork: () => atWork }
  const launch = (status: "in_progress" | "completed"): SessionUpdate => ({ sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update", toolCallId: "sub1", title: "Run invoke_subagent", kind: "other", status })
  const run = start({}, {}, undefined, children)
  run.session.send("Ask a subagent")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update(launch("in_progress"))
  run.agent().update(launch("completed"))
  run.agent().update(USAGE)
  await until(() => run.items().some((item) => item.type === "tool"))
  const results = () => run.items().filter((item) => item.type === "result").length
  await fakeTime(async () => {
    run.agent().endTurn()
    await flush()
    for (const [i, message] of ["How is it going?", "And now?"].entries()) {
      run.session.steer!(message)
      await flush()
      expect(run.agent().sent("session/prompt")).toHaveLength(i + 2)
      expect(results()).toBe(i + 1)
      run.agent().update(text("Still working."))
      run.agent().update(USAGE)
      run.agent().endTurn()
      await flush()
      jest.advanceTimersByTime(REPLY_LIMIT_MS)
      expect(run.session.busy).toBe(true)
    }
    atWork = false
    jest.advanceTimersByTime(CHILD_POLL_MS + SETTLE_MS)
  })
  expect(run.session.busy).toBe(false)
  expect(results()).toBe(3)
  expect(userMessages(run.items()).map((message) => message?.steered)).toEqual([false, false, false])
})

test("progress from a daemon an earlier turn started does not keep a later held turn from handing a message over", async () => {
  const run = start({}, {}, undefined, BACKGROUND)
  run.session.send("Start the server")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update(command("d1", "in_progress", true))
  run.agent().update(USAGE)
  run.agent().endTurn()
  await until(() => !run.session.busy)
  run.session.send("Sleep, then tell me")
  await until(() => run.agent().sent("session/prompt").length === 2)
  run.agent().update(command("t1", "in_progress"))
  run.agent().update(text("STARTED"))
  run.agent().update(USAGE)
  run.agent().endTurn()
  await until(() => run.items().some((item) => item.type === "text" && item.text === "STARTED" && item.done))
  run.agent().update(command("d1-update", "in_progress", true))
  await flush()
  run.session.steer!("How is it going?")
  await until(() => run.agent().sent("session/prompt").length === 3)
  expect(run.items().filter((item) => item.type === "result")).toHaveLength(2)
  expect(userMessages(run.items()).at(-1)).toMatchObject({ text: "How is it going?", steered: false })
})

test("a message while agy runs a call of a reply of its own, between its model calls, is still a steer", async () => {
  const run = await heldTurn()
  run.agent().update(command("t1-update", "completed"))
  run.agent().update(text("Done sleeping, now testing."))
  run.agent().update(command("t2", "in_progress"))
  run.agent().update(USAGE)
  await flush()
  run.session.steer!("How is it going?")
  await until(() => run.agent().sent("session/prompt").length === 2)
  expect(run.items().filter((item) => item.type === "result")).toHaveLength(0)
  expect(userMessages(run.items())[1]).toMatchObject({ text: "How is it going?", steered: true })
})

test("takes no steer while a request waits for the user, while a stop is under way, or before the agent has started", async () => {
  const run = start({}, {}, undefined, BACKGROUND)
  run.session.send("Hello")
  expect(run.session.refusesSteers).toBe(true)
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.session.refusesSteers).toBe(false)
  const answer = run.agent().request("session/request_permission", {
    sessionId: "s1",
    toolCall: { toolCallId: "t1", title: "rm -rf build", kind: "execute" },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
  })
  await until(() => run.items().some((item) => item.type === "permission"))
  expect(run.session.refusesSteers).toBe(true)
  run.session.answerPermission(run.last("permission")!.requestId, "allow")
  await answer
  expect(run.session.refusesSteers).toBe(false)
  await run.session.interrupt()
  expect(run.session.refusesSteers).toBe(true)
  run.agent().endTurn("cancelled")
  await until(() => !run.session.busy)
})

test("a steer the agent has not taken when its turn stops goes back to the queue", async () => {
  const unsent: unknown[] = []
  const run = start({ onUnsent: (messages) => void unsent.push(...messages) }, {}, undefined, BACKGROUND)
  run.session.send("Fix the build")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update(text("Looking"))
  await until(() => run.items().some((item) => item.type === "text"))
  run.session.steer!("Also add a test")
  await until(() => run.agent().sent("session/prompt").length === 2)
  const steered = userMessages(run.items())[1]
  expect(steered?.waiting).toBe(true)
  await run.session.interrupt()
  run.agent().endTurn("end_turn", 0)
  run.agent().endTurn("cancelled")
  await until(() => !run.session.busy)
  expect(run.last("result")).toMatchObject({ stopped: true })
  expect(unsent).toEqual([{ id: expect.any(String), text: "Also add a test" }])
  expect(run.events).toContainEqual({ kind: "items.remove", ids: [(unsent[0] as { id: string }).id] })
  expect((await run.threads.history("/repo", "s1")).filter((item) => item.type === "user")).toHaveLength(1)
})

test("goes on once after an error that may pass: shows it, sends the flavor's prompt into the turn, and fails the turn if it comes again", async () => {
  const passing = { message: "Not found.", resumeWith: "continue", repeats: (text: string) => text.trim() === "! Not found." }
  let failures = 1
  const run = start({}, {}, () => (failures-- > 0 ? passing : undefined))
  run.session.send("Fix the build")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update(text("! Not found."))
  await until(() => run.items().some((item) => item.type === "text"))
  run.agent().endTurn()
  await until(() => run.agent().sent("session/prompt").length === 2)
  expect(run.agent().sent("session/prompt")[1]).toEqual({ sessionId: "s1", prompt: [{ type: "text", text: "continue" }] })
  expect(run.session.busy).toBe(true)
  expect(run.last("notice")).toMatchObject({ text: "Not found.\nComet asked the agent to go on.", warning: true })
  run.agent().update(text("Done."))
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.last("result")).toMatchObject({ isError: false })
  expect((await run.threads.history("/repo", "s1")).map((item) => item.type)).toEqual(["user", "notice", "text", "result"])

  failures = 2
  run.session.send("Again")
  await until(() => run.agent().sent("session/prompt").length === 3)
  run.agent().endTurn()
  await until(() => run.agent().sent("session/prompt").length === 4)
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.last("error")?.message).toBe("Not found.")
  expect(run.last("result")).toMatchObject({ isError: true })
})

test("tracks /compact with live running state, settles on CHECKPOINT, and re-arms fallback tool instructions", async () => {
  let outcome: { compacted: true; stepIndex: number } | { compacted: false; readable: boolean } = { compacted: false, readable: true }
  const run = start({ tools: TOOLS }, {}, undefined, undefined, undefined, { watchCompaction: () => () => outcome })
  run.session.send("Start")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] })
  run.agent().update({ sessionUpdate: "usage_update", used: 150_000, size: 200_000 })
  run.agent().update(text("Ready."))
  run.agent().endTurn()
  await until(() => !run.session.busy)

  run.session.send("/compact keep the plan")
  await until(() => run.agent().sent("session/prompt").length === 2)
  expect(run.last("compaction")).toMatchObject({ status: "running", preTokens: 150_000 })
  const compactId = run.last("compaction")!.id
  outcome = { compacted: true, stepIndex: 10 }
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.last("compaction")).toEqual({ type: "compaction", id: compactId, status: "done", preTokens: 150_000 })
  expect(run.events).toContainEqual({ kind: "context", reading: null })

  outcome = { compacted: false, readable: true }
  run.session.send("Continue")
  await until(() => run.agent().sent("session/prompt").length === 3)
  expect(run.agent().sent("session/prompt")[2].prompt[0].text).toContain("<comet_instructions>")
  run.agent().endTurn()
  await until(() => !run.session.busy)
})

test("removes speculative /compact item if log confirms no checkpoint, and falls back only when log is unreadable with no output", async () => {
  let outcome: { compacted: true; stepIndex: number } | { compacted: false; readable: boolean } = { compacted: false, readable: true }
  const run = start({}, {}, undefined, undefined, undefined, { watchCompaction: () => () => outcome })
  run.session.send("Start")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] })
  run.agent().endTurn()
  await until(() => !run.session.busy)

  run.session.send("/compact")
  await until(() => run.agent().sent("session/prompt").length === 2)
  const droppedId = run.last("compaction")!.id
  run.agent().update(text("I cannot compact right now."))
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.events).toContainEqual({ kind: "items.remove", ids: [droppedId] })

  outcome = { compacted: false, readable: false }
  run.session.send("/compact")
  await until(() => run.agent().sent("session/prompt").length === 3)
  const fallbackId = run.last("compaction")!.id
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.last("compaction")).toEqual({ type: "compaction", id: fallbackId, status: "done" })
})

test("replaces speculative /compact item when ACP compaction_update arrives, and detects auto-compaction CHECKPOINT", async () => {
  let outcome: { compacted: true; stepIndex: number } | { compacted: false; readable: boolean } = { compacted: false, readable: true }
  const run = start({}, {}, undefined, undefined, undefined, { watchCompaction: () => () => outcome })
  run.session.send("Start")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] })
  run.agent().endTurn()
  await until(() => !run.session.busy)

  run.session.send("/compact")
  await until(() => run.agent().sent("session/prompt").length === 2)
  const speculativeId = run.last("compaction")!.id
  run.agent().update({ sessionUpdate: "compaction_update", compactionId: "acp-1", status: "in_progress" })
  await until(() => run.last("compaction")?.id === "compaction:acp-1")
  expect(run.events).toContainEqual({ kind: "items.remove", ids: [speculativeId] })
  run.agent().update({ sessionUpdate: "compaction_update", compactionId: "acp-1", status: "completed" })
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.last("compaction")).toEqual({ type: "compaction", id: "compaction:acp-1", status: "done" })
  expect((await run.threads.history("/repo", "s1")).filter((item) => item.type === "compaction")).toEqual([
    { type: "compaction", id: "compaction:acp-1", status: "done" },
  ])

  run.session.send("Keep going")
  await until(() => run.agent().sent("session/prompt").length === 3)
  run.agent().update(text("Done after auto-compaction."))
  outcome = { compacted: true, stepIndex: 25 }
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.last("compaction")).toMatchObject({ status: "done" })
})

test("settles /compact and ACP compaction items on stop and failure", async () => {
  const run = start({}, {}, undefined, undefined, undefined, { watchCompaction: () => () => ({ compacted: false, readable: true }) })
  run.session.send("Start")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] })
  run.agent().endTurn()
  await until(() => !run.session.busy)

  run.session.send("/compact")
  await until(() => run.agent().sent("session/prompt").length === 2)
  const stoppedId = run.last("compaction")!.id
  await run.session.interrupt()
  run.agent().endTurn("cancelled")
  await until(() => !run.session.busy)
  expect(run.last("compaction")).toEqual({ type: "compaction", id: stoppedId, status: "stopped" })

  run.session.send("/compact")
  await until(() => run.agent().sent("session/prompt").length === 3)
  const failedId = run.last("compaction")!.id
  run.agent().failTurn("Context too small")
  await until(() => !run.session.busy)
  expect(run.last("compaction")).toEqual({ type: "compaction", id: failedId, status: "failed" })
  expect(run.last("error")?.message).toContain("Context too small")
})

test("surfaces Antigravity native subagents via subagent.meta and subagent.items during turns", async () => {
  const childId = "0b1f8d3e-dddd-4a5b-8c7d-000000000001"
  let done = false
  const run = start({}, {}, undefined, undefined, undefined, {
    readChildren: () => [{ id: childId, description: "Auditor", type: "research", status: done ? "completed" : "running", ...(done ? { endedAt: 500, summary: "All good" } : {}) }],
    readChildTranscript: (_id, state) => {
      if (state.offset > 0) return { items: [] }
      state.offset = 5
      return { model: "gemini-4-neon", items: [{ type: "tool", id: "st1", name: "Read", kind: "read", summary: "a.ts", label: "Read a.ts" }] }
    },
  })
  run.session.send("Audit repo")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "tool_call", toolCallId: "inv-1", title: "Run invoke_subagent", kind: "other", status: "in_progress", rawInput: { Role: "Auditor", Prompt: "Audit it" }, rawOutput: { conversationId: childId } })
  await until(() => run.events.some((e) => e.kind === "subagent.meta" && e.subagent.id === childId))
  done = true
  run.agent().endTurn()
  await until(() => !run.session.busy)
  expect(run.events).toContainEqual({ kind: "subagent.items", id: childId, items: [{ type: "tool", id: "st1", name: "Read", kind: "read", summary: "a.ts", label: "Read a.ts" }], toolUses: 1 })
  expect(run.events.findLast((e) => e.kind === "subagent.meta" && e.subagent.id === childId)).toMatchObject({
    kind: "subagent.meta",
    subagent: { id: childId, status: "completed", summary: "All good", endedAt: 500, model: "gemini-4-neon" },
  })
})

test("forceStop preserves preTokens on compaction and cancels open permission requests", async () => {
  const run = start({}, {}, undefined, undefined, undefined, { watchCompaction: () => () => ({ compacted: false, readable: true }) })
  run.session.send("Start")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "usage_update", used: 42_000, size: 200_000 })
  run.agent().update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] })
  run.agent().endTurn()
  await until(() => !run.session.busy)

  run.session.send("/compact")
  await until(() => run.agent().sent("session/prompt").length === 2)
  const req = run.agent().request("session/request_permission", {
    sessionId: "s1",
    toolCall: { toolCallId: "perm-fs", title: "Allow write?", kind: "edit" },
    options: [{ optionId: "once", name: "Allow", kind: "allow_once" }],
  })
  await until(() => run.last("permission")?.requestId === "perm-fs")
  void run.session.interrupt()
  expect(run.session.forceStop()).toBe(true)
  expect(await req).toEqual({ outcome: { outcome: "cancelled" } })
  expect(run.last("compaction")).toMatchObject({ status: "stopped", preTokens: 42_000 })
  expect(run.session.busy).toBe(false)
})

test("conclude settles open tools on unfinished stop reasons and settles unstarted pending tools on normal end", async () => {
  const run = start()
  run.session.send("Run")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "tool_call", toolCallId: "t-pending", title: "Pending tool", kind: "read", status: "pending" })
  run.agent().update({ sessionUpdate: "tool_call", toolCallId: "t-prog", title: "Running cmd", kind: "execute", status: "in_progress", rawInput: { command: "echo hi" } })
  await until(() => run.items().filter((i) => i.type === "tool").length === 2)
  run.agent().endTurn("end_turn")
  await until(() => !run.session.busy)
  expect(run.items().findLast((i) => i.id === "t-pending")).toMatchObject({ type: "tool", result: { isError: true } })
  expect(run.items().findLast((i) => i.id === "t-prog")).not.toHaveProperty("result")

  run.session.send("More")
  await until(() => run.agent().sent("session/prompt").length === 2)
  run.agent().endTurn("max_tokens")
  await until(() => !run.session.busy)
  expect(run.items().findLast((i) => i.id === "t-prog")).toMatchObject({ type: "tool", result: { isError: true } })
})

test("ephemeral close removes brainFolder files and close during in-flight start aborts setup", async () => {
  const uuid = "0b1f8d3e-eeee-4a5b-8c7d-000000000001"
  const brainDir = join(brainFolder(uuid), ".system_generated")
  mkdirSync(brainDir, { recursive: true })
  writeFileSync(join(brainDir, "marker.json"), "{}")
  const eph = start({ ephemeral: true }, { "session/new": () => ({ sessionId: uuid, configOptions: FAKE_OPTIONS, modes: { currentModeId: "default" } }) })
  eph.session.send("Once")
  await until(() => eph.agent().sent("session/prompt").length === 1)
  eph.session.close()
  await until(() => !existsSync(brainFolder(uuid)))

  let finishNew!: (res: unknown) => void
  const late = start({}, { "session/new": () => new Promise((resolve) => (finishNew = resolve)) })
  late.session.send("Too late")
  await until(() => late.agent().sent("session/new").length === 1)
  late.session.close()
  finishNew({ sessionId: "late-1", configOptions: FAKE_OPTIONS, modes: { currentModeId: "default" } })
  await Bun.sleep(20)
  expect(late.agent().sent("session/prompt")).toEqual([])
  expect(late.ids).toEqual([])
})

test("notifies on unsupported permissionMode fallback, syncs settings across current_mode_update, and handles configure resets and races", async () => {
  const modes: string[] = []
  const run = start(
    {
      settings: { agent: "antigravity", model: "claude-sonnet", effort: "low", permissionMode: "auto" },
      onModeChanged: (mode) => void modes.push(mode),
    },
    {},
    undefined,
    undefined,
    undefined,
    {
      resolveMode: (mode) =>
        mode === "auto"
          ? { mode: "default", id: "default", fellBack: true }
          : { mode, id: mode === "bypassPermissions" ? "never-ask" : "default", fellBack: false },
    },
  )
  run.session.send("Start")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(modes).toEqual(["default"])
  expect(run.items().flatMap((item) => (item.type === "notice" && item.warning ? [item.text] : []))).toEqual(["Antigravity does not support Auto on this account, so Comet switched this thread to Supervised."])

  const noticesBefore = run.items().filter((item) => item.type === "notice").length
  await run.session.configure({ agent: "antigravity", model: "default", permissionMode: "default" })
  expect(run.items().filter((item) => item.type === "notice")).toHaveLength(noticesBefore)
  expect(run.agent().sent("session/set_config_option").slice(-2)).toEqual([
    { sessionId: "s1", configId: "model", value: "gemini-pro" },
    { sessionId: "s1", configId: "thinking", value: "high" },
  ])

  run.agent().update({ sessionUpdate: "current_mode_update", currentModeId: "never-ask" })
  await until(() => modes.includes("bypassPermissions"))
  run.agent().die("crash")
  await until(() => !run.session.busy)
  run.agents.push(fakeAcpAgent({ "session/new": () => ({ sessionId: "s1", configOptions: FAKE_OPTIONS, modes: { currentModeId: "default" } }) }))
  run.session.send("Reconnect")
  await until(() => run.agent().sent("session/prompt").length === 1)
  expect(run.agent().sent("session/set_mode")).toEqual([{ sessionId: "s1", modeId: "never-ask" }])

  let releaseNew!: (res: unknown) => void
  const racing = start(
    { settings: { ...SETTINGS, model: "default", effort: undefined, permissionMode: "default" } },
    { "session/new": () => new Promise((resolve) => (releaseNew = resolve)) },
  )
  racing.session.send("Hello")
  await until(() => racing.agent().sent("session/new").length === 1)
  void racing.session.configure({ agent: "antigravity", model: "claude-sonnet", effort: "low", permissionMode: "default" })
  releaseNew({ sessionId: "race-1", configOptions: FAKE_OPTIONS, modes: { currentModeId: "default" } })
  await until(() => racing.agent().sent("session/prompt").length === 1)
  expect(racing.agent().sent("session/set_config_option")).toContainEqual({ sessionId: "race-1", configId: "model", value: "claude-sonnet" })
})

test("enriches usage_update context readings from transcript.jsonl when present", async () => {
  const sid = "0b1f8d3e-aaaa-4a5b-8c7d-000000000002"
  const transcriptPath = join(brainFolder(sid), ".system_generated", "logs", "transcript.jsonl")
  mkdirSync(dirname(transcriptPath), { recursive: true })
  writeFileSync(
    transcriptPath,
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      model: "gemini-pro-high",
      input_tokens: 4_000,
      cache_read_tokens: 16_000,
      output_tokens: 500,
    }) + "\n",
  )

  const run = start({}, { "session/new": () => ({ sessionId: sid, configOptions: FAKE_OPTIONS, modes: { currentModeId: "default" } }) })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "usage_update", used: 20_500, size: 200_000 })
  await until(() => run.events.some((event) => event.kind === "context"))
  expect(run.events.findLast((event) => event.kind === "context")).toEqual({
    kind: "context",
    reading: {
      percent: 10,
      tokens: 20_500,
      maxTokens: 200_000,
      model: "Gemini Pro",
      last: { inputTokens: 20_000, cachedInputTokens: 16_000, outputTokens: 500 },
      total: { inputTokens: 20_000, cachedInputTokens: 16_000, outputTokens: 500 },
    },
  })
  run.agent().endTurn()
  await until(() => !run.session.busy)
})

test("tells apart two models with one name, as the picker does, when no transcript names the model", async () => {
  const [model, thinking] = FAKE_OPTIONS as [ConfigOption, ConfigOption]
  const configOptions = [{ ...model, currentValue: "gemini-pro-preview", options: [{ value: "gemini-pro", name: "Gemini Pro" }, { value: "gemini-pro-preview", name: "Gemini Pro" }] }, thinking]
  const run = start({ settings: { ...SETTINGS, model: "default", effort: undefined } }, { "session/new": () => ({ sessionId: "s1", configOptions, modes: { currentModeId: "default" } }) })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "usage_update", used: 20_500, size: 200_000 })
  await until(() => run.events.some((event) => event.kind === "context"))
  const named = run.events.flatMap((event) => (event.kind === "init" ? [event.model] : event.kind === "context" ? [event.reading?.model] : []))
  expect(new Set(named)).toEqual(new Set(["Gemini Pro (gemini-pro-preview)"]))
  run.agent().endTurn()
  await until(() => !run.session.busy)
})

test("drops stale async transcript usage read if compaction clears context mid-read", async () => {
  const sid = "0b1f8d3e-aaaa-4a5b-8c7d-000000000003"
  const transcriptPath = join(brainFolder(sid), ".system_generated", "logs", "transcript.jsonl")
  mkdirSync(dirname(transcriptPath), { recursive: true })
  writeFileSync(
    transcriptPath,
    JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100 }) + "\n",
  )

  const run = start({}, { "session/new": () => ({ sessionId: sid, configOptions: FAKE_OPTIONS, modes: { currentModeId: "default" } }) })
  run.session.send("Hello")
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "usage_update", used: 20_500, size: 200_000 })
  run.agent().update({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" })
  await Bun.sleep(25)
  expect(run.events.filter((event) => event.kind === "context")).toEqual([{ kind: "context", reading: null }])
  run.agent().endTurn()
  await until(() => !run.session.busy)
})

test("still emits base context reading when transcript.jsonl is unreadable without rejecting", async () => {
  const sid = "0b1f8d3e-aaaa-4a5b-8c7d-000000000004"
  const transcriptPath = join(brainFolder(sid), ".system_generated", "logs", "transcript.jsonl")
  mkdirSync(dirname(transcriptPath), { recursive: true })
  writeFileSync(transcriptPath, "{}\n")
  chmodSync(transcriptPath, 0o000)

  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => void unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  try {
    const run = start({}, { "session/new": () => ({ sessionId: sid, configOptions: FAKE_OPTIONS, modes: { currentModeId: "default" } }) })
    run.session.send("Hello")
    await until(() => run.agent().sent("session/prompt").length === 1)
    run.agent().update({ sessionUpdate: "usage_update", used: 20_500, size: 200_000 })
    await until(() => run.events.some((event) => event.kind === "context"))
    expect(run.events.findLast((event) => event.kind === "context")).toEqual({
      kind: "context",
      reading: { percent: 10, tokens: 20_500, maxTokens: 200_000, model: "Claude Sonnet" },
    })
    run.agent().endTurn()
    await until(() => !run.session.busy)
    expect(unhandled).toEqual([])
  } finally {
    process.off("unhandledRejection", onUnhandled)
    chmodSync(transcriptPath, 0o644)
  }
})

test("a run that waits on a subagent after its turn fails when agy exits, and names the subagent", async () => {
  const childId = "0b1f8d3e-dddd-4a5b-8c7d-000000000002", ended: RunOutcome[] = []
  let run!: ReturnType<typeof start>
  const open = (_dir: string, emit: Emit, options: DriverSessionConfig) => {
    run = start(options, {}, undefined, undefined, undefined, { readChildren: () => [{ id: childId, description: "Auditor", status: "running" }], readChildTranscript: () => ({ items: [] }) }, emit)
    return run.session
  }
  const runs = new SessionRuns({ open }, "/repo", { settings: SETTINGS, onSessionId: () => {} }, { request: () => {}, ended: (outcome) => void ended.push(outcome) })
  runs.send({ text: "Audit" })
  await until(() => run.agent().sent("session/prompt").length === 1)
  run.agent().update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I will report later." } })
  run.agent().update({ sessionUpdate: "tool_call", toolCallId: "inv-1", title: "Run invoke_subagent", kind: "other", status: "completed", rawInput: { Role: "Auditor", Prompt: "Audit it" }, rawOutput: { conversationId: childId } })
  run.agent().endTurn()
  await until(() => !runs.session.busy)
  expect(ended).toEqual([])
  run.agent().die("crashed", 2)
  await until(() => ended.length > 0)
  expect(ended).toEqual([{ status: "failed", error: expect.stringContaining("This work was lost when its process exited, and will not report back: the subagent “Auditor”."), lastAnswer: "I will report later." }])
  expect(run.items().some((item) => item.type === "error")).toBe(false)
  runs.close()
})

const CHILD = "0b1f8d3e-dddd-4a5b-8c7d-000000000003"
const CHILD_CALL = { sessionUpdate: "tool_call", toolCallId: "inv-1", title: "Run invoke_subagent", kind: "other", status: "completed", rawInput: { Role: "Auditor", Prompt: "Audit it" }, rawOutput: { conversationId: CHILD } } as const
/** Records the exits the session reports and the ends of its subagents, in order. */
function withChild(check?: PromptCheck, watch?: SilenceWatch) {
  const order: string[] = []
  const run = start({ onExit: (why) => void order.push(why) }, {}, check, undefined, watch, { readChildren: () => [{ id: CHILD, description: "Auditor", status: "running" }], readChildTranscript: () => ({ items: [] }) }, (event) => {
    if (event.kind === "subagent.meta" && event.subagent.status !== "running") order.push(`subagent ${event.subagent.status}`)
  })
  return { run, order, childRuns: () => run.events.some((event) => event.kind === "subagent.meta" && event.subagent.status === "running") }
}

test("a silent prompt reports why Comet ended the process, before its subagents stop", async () => {
  const silent = "The agent sent nothing for 15 minutes, so Comet stopped it. The next message starts it again."
  for (const [replied, failure, why] of [[false, undefined, silent], [true, "Quota reached.", "Quota reached."], [true, undefined, "The connection was closed."]] as const) {
    await fakeTime(async () => {
      const { run, order, childRuns } = withChild(() => (failure ? { message: failure } : undefined), silence(replied))
      run.session.send("Hello")
      await land()
      run.agent().update(CHILD_CALL)
      await land()
      expect(childRuns()).toBe(true)
      jest.advanceTimersByTime(SILENCE_MS)
      await land()
      expect(run.session.busy).toBe(false)
      expect(order).toEqual([why, "subagent stopped"])

      run.agents.push(fakeAcpAgent())
      run.session.send("Again")
      await land()
      run.agent().die("crashed", 2)
      await land()
      expect(order.at(-1)).not.toBe(why)
    })
  }
})

test("a needed sign-in is why the process ended, before its subagents stop, and signs the account out once", async () => {
  for (const how of ["line", "prompt", "idle"] as const) {
    const { run, order, childRuns } = withChild()
    run.session.send("Hello")
    await until(() => run.agent().sent("session/prompt").length === 1)
    run.agent().update(CHILD_CALL)
    await until(childRuns)
    if (how === "idle") {
      run.agent().endTurn()
      await until(() => !run.session.busy)
    }
    if (how === "prompt") run.agent().failTurn("Authentication required", -32000)
    else for (let at = 0; at < 2; at++) run.agent().print(SIGN_IN_LINE)
    await until(() => order.length > 0 && !run.session.busy)
    expect({ how, order }).toEqual({ how, order: [SIGN_IN_TO_SEND, "subagent stopped"] })
    expect(run.last("error")?.message).toBe(how === "idle" ? undefined : SIGN_IN_TO_SEND)
    expect(run.signedOut()).toBe(1)

    run.agents.push(fakeAcpAgent())
    run.session.send("Again")
    await until(() => run.agent().sent("session/prompt").length === 1)
    run.agent().die("crashed", 2)
    await until(() => order.length > 2)
    expect(order[2]).toContain("exited with code 2")
    await until(() => !run.session.busy)
    expect(run.last("error")?.message).toContain("exited with code 2")
    expect(run.signedOut()).toBe(1)
  }
})

const IDLE_MS = 20 * 60_000
const exited = (agent: ReturnType<typeof fakeAcpAgent>) => {
  const seen = { exited: false }
  void agent.process.exited.then(() => (seen.exited = true))
  return () => seen.exited
}

/** A session whose first turn is over, on fake time. */
async function idleSession(parts: { readonly background?: Partial<BackgroundWork>; readonly hooks?: Partial<AntigravityHooks>; readonly updates?: readonly SessionUpdate[] }, body: (run: ReturnType<typeof start>, isClosed: () => boolean, exits: string[]) => Promise<void>) {
  const exits: string[] = []
  await fakeTime(async () => {
    const run = start({ onExit: (why) => void exits.push(why) }, {}, undefined, { ...antigravityBackground, pendingReply: () => false, childrenAtWork: () => false, ...parts.background }, undefined, parts.hooks)
    const isClosed = exited(run.agent())
    run.session.send("Hello")
    await land()
    for (const update of parts.updates ?? []) run.agent().update(update)
    run.agent().update(USAGE)
    await land()
    run.agent().endTurn()
    await land()
    await body(run, isClosed, exits)
    run.session.close()
  })
}
const wait = async (ms: number) => { jest.advanceTimersByTime(ms); await land() }

test("an idle session closes agy after 20 minutes and shows nothing for it, and the next message resumes the conversation", async () => {
  await idleSession({}, async (run, isClosed, exits) => {
    const shown = run.events.length
    await wait(IDLE_MS - 1)
    expect(isClosed()).toBe(false)
    await wait(1)
    expect(isClosed()).toBe(true)
    expect([run.events.length, exits, run.session.busy]).toEqual([shown, [], false])

    run.agents.push(fakeAcpAgent())
    run.session.send("Go on")
    await land()
    expect(run.agent().sent("session/resume")).toEqual([expect.objectContaining({ sessionId: "s1", cwd: "/repo" })])
    expect(run.agent().sent("session/set_mode")).toEqual([{ sessionId: "s1", modeId: "never-ask" }])
    expect(run.agent().sent("session/prompt")).toEqual([{ sessionId: "s1", prompt: [{ type: "text", text: "Go on" }] }])
    run.agent().endTurn()
    await land()
    expect(run.last("result")).toMatchObject({ isError: false })
    expect(run.ids).toEqual(["s1"])
  })
})

test("a message starts the 20 minutes again, and a turn that runs keeps agy however long it takes", async () => {
  await idleSession({}, async (run, isClosed) => {
    await wait(IDLE_MS - 1)
    run.session.send("Long work")
    await land()
    await wait(3 * IDLE_MS)
    expect(isClosed()).toBe(false)
    run.agent().endTurn()
    await land()
    await wait(IDLE_MS - 1)
    expect(isClosed()).toBe(false)
    await wait(1)
    expect(isClosed()).toBe(true)
  })
})

test("a session keeps agy while a command runs in the background, and waits 20 minutes again once it ends", async () => {
  await idleSession({ updates: [command("t1", "in_progress", true)] }, async (run, isClosed) => {
    expect(run.session.busy).toBe(false)
    for (let i = 0; i < 6; i++) await wait(IDLE_MS)
    expect(isClosed()).toBe(false)
    run.agent().update(command("t1-update", "completed", true))
    await land()
    await wait(IDLE_MS - 1)
    expect(isClosed()).toBe(false)
    await wait(1)
    expect(isClosed()).toBe(true)
  })
})

const background = (run: ReturnType<typeof start>) => run.events.flatMap((event) => (event.kind === "background" ? [event.tasks.map((task) => task.id)] : []))

test("the background list has a daemon from its start, and no command of the open turn", async () => {
  await fakeTime(async () => {
    const run = start({}, {}, undefined, antigravityBackground)
    run.session.send("Start the server, then test it")
    await land()
    const startedAt = Date.now()
    for (const update of [command("t1", "in_progress"), command("dev", "in_progress", true)]) run.agent().update(update)
    await land()
    jest.advanceTimersByTime(1_000)
    for (const update of [command("dev-update", "in_progress", true), command("t1-update", "completed")]) run.agent().update(update)
    await land()
    expect(run.events.filter((event) => event.kind === "background")).toEqual([{ kind: "background", tasks: [{ id: "dev", label: "sleep 20 && echo DONE", startedAt, canStop: false }] }])
    run.agent().endTurn()
    await land()
    run.agent().update(command("dev-update", "failed", true))
    await land()
    expect([run.session.busy, background(run)]).toEqual([false, [["dev"], []]])
    run.session.close()
  })
})

const proxied: SessionUpdate = { sessionUpdate: "tool_call", toolCallId: "wait", title: "MCP Tool task_wait", kind: "execute", status: "in_progress", rawInput: { ServerName: "comet", ToolName: "task_wait", Arguments: {} } }

test("the background list gets a command that outlives its turn, but no schedule and no MCP call, and empties when agy goes", async () => {
  const schedule: SessionUpdate = { sessionUpdate: "tool_call", toolCallId: "wake", title: "Run schedule", kind: "other", status: "in_progress" }
  await idleSession({ updates: [command("t1", "in_progress"), schedule, proxied] }, async (run) => {
    expect([run.session.busy, background(run)]).toEqual([true, []])
    run.session.steer!("What else?")
    await land()
    expect(background(run)).toEqual([["t1"]])
    run.agent().die("crashed", 2)
    await land()
    expect(background(run)).toEqual([["t1"], []])
  })
})

test.each([["a command", command("t1", "in_progress")], ["an MCP call", proxied]])("a session keeps agy when its turn gave up on %s that still runs", async (_, update) => {
  await idleSession({ updates: [update] }, async (run, isClosed) => {
    expect(run.session.busy).toBe(true)
    await wait(HOLD_LIMIT_MS)
    expect(run.session.busy).toBe(false)
    await wait(3 * IDLE_MS)
    expect(isClosed()).toBe(false)
  })
})

test("a session keeps agy while a reply waits in its inbox or a subagent works, and closes it once neither does", async () => {
  let pending = false, works = false
  await idleSession({ background: { pendingReply: () => pending, childrenAtWork: () => works } }, async (_run, isClosed) => {
    pending = true
    await wait(IDLE_MS)
    pending = false; works = true
    await wait(IDLE_MS)
    expect(isClosed()).toBe(false)
    works = false
    await wait(IDLE_MS)
    expect(isClosed()).toBe(true)
  })
})

test("a session keeps agy while a command of a subagent that reported still runs, or the subagent goes on by itself", async () => {
  let lines: ThreadItem[] = [], transcript!: ChildTranscriptState
  const hooks: Partial<AntigravityHooks> = {
    readChildren: () => [{ id: CHILD, description: "Auditor", status: "completed" }],
    readChildTranscript: (_id, state) => {
      transcript = state
      if (!state.seq++) state.running.push({ id: "old", name: "run_command", args: {}, task: "t0", startedAt: 0 }, { id: "dev", name: "run_command", args: {}, task: "t1", startedAt: Date.now() })
      return { items: lines.splice(0) }
    },
  }
  await idleSession({ updates: [CHILD_CALL], hooks }, async (run, isClosed) => {
    await wait(2 * IDLE_MS)
    expect(isClosed()).toBe(false)
    transcript.running.pop()
    lines = [{ type: "text", id: "late", text: "The server stopped.", done: true }]
    await wait(IDLE_MS)
    expect(isClosed()).toBe(false)
    expect(run.events).toContainEqual(expect.objectContaining({ kind: "subagent.items", id: CHILD, items: [expect.objectContaining({ id: "late" })] }))
    await wait(IDLE_MS)
    expect(isClosed()).toBe(true)
  })
})

test("a session closes agy when its files say for longer than a turn would wait that a reply is due or a subagent works", async () => {
  for (const [due, works, looks] of [[true, false, 1], [false, true, 2], [true, true, 2]] as const) {
    let idle = false
    await idleSession({ background: { pendingReply: () => idle && due, childrenAtWork: () => idle && works } }, async (_run, isClosed) => {
      idle = true
      for (let i = 0; i < looks; i++) await wait(IDLE_MS)
      expect(isClosed()).toBe(false)
      await wait(IDLE_MS)
      expect(isClosed()).toBe(true)
    })
  }
})

test("a new turn starts the wait for a reply again", async () => {
  let due = false
  await idleSession({ background: { pendingReply: () => due } }, async (run, isClosed) => {
    due = true
    await wait(IDLE_MS)
    run.agent().update(text("The reply"))
    await land()
    run.agent().update(USAGE)
    await wait(SETTLE_MS + REPLY_LIMIT_MS)
    await wait(SETTLE_MS)
    expect(run.session.busy).toBe(false)
    await wait(IDLE_MS)
    expect(isClosed()).toBe(false)
    await wait(IDLE_MS)
    expect(isClosed()).toBe(true)
  })
})

test("a session closes agy when a subagent's transcript never says that a command ended, and shows the command as stopped", async () => {
  const hooks: Partial<AntigravityHooks> = {
    readChildren: () => [{ id: CHILD, description: "Auditor", status: "completed" }],
    readChildTranscript: (_id, state) => {
      if (!state.seq++) state.running.push({ id: "dev", name: "run_command", args: { CommandLine: "vite" }, task: "t1", startedAt: Date.now() })
      return { items: [] }
    },
  }
  await idleSession({ updates: [CHILD_CALL], hooks }, async (run, isClosed) => {
    await wait(IDLE_MS)
    await wait(IDLE_MS)
    expect(isClosed()).toBe(false)
    await wait(IDLE_MS)
    expect(isClosed()).toBe(true)
    expect(run.events).toContainEqual(expect.objectContaining({ kind: "subagent.items", id: CHILD, items: [expect.objectContaining({ id: "dev", label: "Stopped vite" })] }))
  })
})

test("a message that comes while an idle close looks for work keeps agy", async () => {
  let release: (() => void) | undefined, hold = false
  const hooks: Partial<AntigravityHooks> = {
    readChildren: () => [{ id: CHILD, description: "Auditor", status: "completed" }],
    readChildTranscript: () => (hold ? new Promise((resolve) => (release = () => resolve({ items: [] }))) : { items: [] }),
  }
  await idleSession({ updates: [CHILD_CALL], hooks }, async (run, isClosed) => {
    hold = true
    await wait(IDLE_MS)
    expect(release).toBeDefined()
    run.session.send("Wait")
    release!()
    await land()
    expect(isClosed()).toBe(false)
    expect(run.agent().sent("session/prompt")).toHaveLength(2)
  })
})

test("a background command ends with the agy that ran it, so the next one can close when idle", async () => {
  await idleSession({ updates: [command("t1", "in_progress", true)] }, async (run) => {
    run.agent().die("crashed", 2)
    await land()
    expect(run.items().findLast((item) => item.id === "t1")).toMatchObject({ result: { isError: true } })
    run.agents.push(fakeAcpAgent())
    const isClosed = exited(run.agent())
    run.session.send("Again")
    await land()
    run.agent().endTurn()
    await land()
    await wait(IDLE_MS)
    expect(isClosed()).toBe(true)
  })
})

test("closes agy and stops a subagent that remains running past HOLD_LIMIT_MS", async () => {
  const hooks: Partial<AntigravityHooks> = {
    readChildren: () => [{ id: CHILD, description: "Stuck", status: "running" }],
    readChildTranscript: () => ({ items: [] }),
  }
  await idleSession({ updates: [CHILD_CALL], hooks }, async (run, isClosed) => {
    await wait(IDLE_MS)
    await wait(IDLE_MS)
    expect(isClosed()).toBe(false)
    await wait(IDLE_MS)
    expect(isClosed()).toBe(true)
    expect(run.events).toContainEqual(expect.objectContaining({ kind: "subagent.meta", subagent: expect.objectContaining({ id: CHILD, status: "stopped" }) }))
  })
})

test("marks a previously seen running subagent as stopped when it vanishes from a defined snapshot list", async () => {
  let snaps: readonly ChildSnapshot[] | undefined = [{ id: CHILD, description: "Worker", status: "running" }]
  const hooks: Partial<AntigravityHooks> = {
    readChildren: () => snaps,
    readChildTranscript: () => ({ items: [] }),
  }
  await idleSession({ updates: [CHILD_CALL], hooks }, async (run, isClosed) => {
    snaps = undefined
    await wait(IDLE_MS)
    expect(isClosed()).toBe(false)
    snaps = []
    await wait(IDLE_MS)
    expect(run.events).toContainEqual(expect.objectContaining({ kind: "subagent.meta", subagent: expect.objectContaining({ id: CHILD, status: "stopped" }) }))
    await wait(IDLE_MS)
    expect(isClosed()).toBe(true)
  })
})

test("clears listed background commands when a turn stops or fails", async () => {
  await fakeTime(async () => {
    const run = start({}, {}, undefined, antigravityBackground)
    run.session.send("Start daemon")
    await land()
    run.agent().update(command("dev", "in_progress", true))
    await land()
    expect(background(run)).toEqual([["dev"]])
    await run.session.interrupt()
    run.agent().endTurn("cancelled")
    await wait(CANCEL_EXIT_GRACE_MS)
    await land()
    expect(background(run)).toEqual([["dev"], []])
    run.session.close()
  })
})

test("stopping a later turn or hitting refusal keeps an earlier live daemon command listed", async () => {
  await fakeTime(async () => {
    const run = start({}, {}, undefined, antigravityBackground)
    run.session.send("Start daemon")
    await land()
    run.agent().update(command("dev", "in_progress", true))
    run.agent().endTurn()
    await land()
    expect(background(run)).toEqual([["dev"]])

    run.session.send("Second turn")
    await land()
    run.agent().endTurn("refusal")
    await land()
    expect(background(run)).toEqual([["dev"]])

    run.session.send("Third turn")
    await land()
    await run.session.interrupt()
    run.agent().endTurn("cancelled")
    await wait(CANCEL_EXIT_GRACE_MS)
    await land()
    expect(background(run)).toEqual([["dev"]])
    run.session.close()
  })
})
