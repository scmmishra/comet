import { expect, jest, test } from "bun:test"
import type { PermissionAnswer, RunSettings, ThreadEvent, ThreadItem } from "@comet/protocol"
import { until } from "../../test-support"
import type { DriverSessionConfig } from "../../engine/driver"
import { SessionRuns, type RunOutcome } from "../../engine/run"
import { RpcError } from "../../platform/json-rpc"
import { ENCRYPTED_HISTORY, REQUEST_TOO_LARGE } from "./history"
import { fakeAppServer, MODELS } from "./test-app-server"
import { ModelCatalog } from "./models"
import { AppServer } from "./server"
import { CodexSession } from "./session"

const DIR = "/Users/ada/project"
const THREAD = "01a0d604-1f8d-7522-8fe1-371c6626896e"
const TURN = "01a0d604-2095-7fb0-a7e6-3f63d1949bbe"
const SETTINGS: RunSettings = { agent: "codex", model: "default", permissionMode: "default" }

const FULL_ACCESS_APPROVAL = { granular: { mcp_elicitations: true, request_permissions: false, rules: false, sandbox_approval: false, skill_approval: false } }

const turn = (status: string, extra: object = {}) => ({ id: TURN, items: [], itemsView: "notLoaded", status, error: null, startedAt: 1790296989, completedAt: null, durationMs: null, ...extra })

function setup(options: Partial<DriverSessionConfig> = {}) {
  const codex = fakeAppServer()
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("thread/start", { thread: { id: THREAD }, model: "gpt-6.1-sol" })
  codex.answer("thread/resume", { thread: { id: THREAD }, model: "gpt-6.1-sol" })
  codex.answer("turn/start", { turn: turn("inProgress", { startedAt: null }) })
  codex.answer("turn/steer", { turnId: TURN })
  codex.answer("turn/interrupt", {})
  codex.answer("thread/unsubscribe", { status: "unsubscribed" })
  codex.answer("config/read", { config: {}, layers: null })
  const server = new AppServer(codex.launch)
  const events: ThreadEvent[] = []
  const sessionIds: string[] = []
  const session = new CodexSession(DIR, (event) => void events.push(event), { settings: SETTINGS, onSessionId: (id) => void sessionIds.push(id), ...options }, server, new ModelCatalog(server))
  const items = () => events.flatMap((event) => (event.kind === "item" ? [event.item] : []))
  const last = <T extends ThreadItem["type"]>(type: T) => items().findLast((item): item is Extract<ThreadItem, { type: T }> => item.type === type)
  return { codex, server, session, events, sessionIds, items, last }
}

async function started(s: ReturnType<typeof setup>) {
  s.session.send("Hello")
  await until(() => s.codex.sent("turn/start").length > 0)
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  await until(() => s.events.some((event) => event.kind === "init"))
}

const item = (method: "item/started" | "item/completed", found: object) => [method, { threadId: THREAD, turnId: TURN, item: found }] as const

test("runs a whole turn: the thread, the message with its settings, and every item Codex reports", async () => {
  const tools = { name: "comet", url: "http://127.0.0.1:4000/mcp", authorization: "Bearer t", timeoutMs: 3_900_000, autoApprovedTools: [], instructions: "Hand work to other agents." }
  const s = setup({ settings: { agent: "codex", model: "gpt-6-luna", effort: "high", fast: true, permissionMode: "acceptEdits" }, tools })
  s.session.send("Fix the bug", [{ mediaType: "image/png", data: "iVBOR" }])
  const message = s.items()[0]!
  expect(message).toMatchObject({ type: "user", text: "Fix the bug", images: [{ mediaType: "image/png", data: "iVBOR" }] })
  expect(s.events[1]).toEqual({ kind: "status", busy: true })
  await until(() => s.codex.sent("turn/start").length > 0)
  expect(s.codex.sent("thread/start")).toEqual([
    {
      cwd: DIR,
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
      model: "gpt-6-luna",
      config: {
        mcp_optional_startup_grace_ms: 10000,
        "features.concurrent_reasoning_summaries": true,
        "mcp_servers.comet": { url: tools.url, http_headers: { Authorization: "Bearer t" }, tool_timeout_sec: 3900, omit_tools_from: ["code_mode", "deferred"] },
      },
      developerInstructions: "Hand work to other agents.",
    },
  ])
  expect(s.sessionIds).toEqual([THREAD])
  expect(s.codex.sent("turn/start")).toEqual([
    {
      threadId: THREAD,
      clientUserMessageId: message.id,
      input: [
        { type: "text", text: "Fix the bug", text_elements: [] },
        { type: "image", url: "data:image/png;base64,iVBOR" },
      ],
      summary: "auto",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
      model: "gpt-6-luna",
      effort: "high",
      serviceTier: "priority",
    },
  ])

  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  s.codex.notify(...item("item/started", { type: "userMessage", id: "u1", clientId: message.id, content: [] }))
  s.codex.notify(...item("item/started", { type: "reasoning", id: "rs_1", summary: [], content: [] }))
  s.codex.notify(...item("item/completed", { type: "reasoning", id: "rs_1", summary: ["**Reading the code**", "Then fixing it."], content: [] }))
  s.codex.notify(...item("item/started", { type: "agentMessage", id: "msg_1", text: "", phase: "commentary" }))
  s.codex.notify("item/agentMessage/delta", { threadId: THREAD, turnId: TURN, itemId: "msg_1", delta: "Running" })
  s.codex.notify("item/agentMessage/delta", { threadId: THREAD, turnId: TURN, itemId: "msg_1", delta: " tests." })
  s.codex.notify(...item("item/completed", { type: "agentMessage", id: "msg_1", text: "Running tests.", phase: "commentary" }))
  const command = { type: "commandExecution", id: "exec-1", command: "/bin/zsh -lc 'npm test'", cwd: DIR, status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null }
  s.codex.notify(...item("item/started", command))
  s.codex.notify(...item("item/completed", { ...command, status: "completed", aggregatedOutput: "1 failing", exitCode: 1 }))
  const patch = { type: "fileChange", id: "exec-2", status: "completed", changes: [{ path: `${DIR}/src/a.ts`, kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-const a = 1\n+const a = 2\n" }, { path: `${DIR}/b.txt`, kind: { type: "add" }, diff: "new\n" }] }
  s.codex.notify(...item("item/completed", patch))
  s.codex.notify("thread/tokenUsage/updated", { threadId: THREAD, turnId: TURN, tokenUsage: { total: { totalTokens: 9 }, last: { totalTokens: 9 }, modelContextWindow: null } })
  s.codex.notify("thread/tokenUsage/updated", { threadId: THREAD, turnId: TURN, tokenUsage: { total: { totalTokens: 9 }, last: { totalTokens: 25840 }, modelContextWindow: 258400 } })
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { completedAt: 1790296994, durationMs: 4289 }) })
  await until(() => !s.session.busy)

  const after = s.events.slice(s.events.findIndex((event) => event.kind === "init"))
  expect(after[0]).toEqual({ kind: "init", model: "GPT-6-Luna" })
  const shown = after.flatMap((event): (ThreadItem | string)[] => (event.kind === "item" ? [event.item] : event.kind === "text.delta" ? [event.delta] : []))
  expect(shown).toEqual([
    { type: "thinking", id: "rs_1", kind: "thought", label: "Thought" },
    { type: "thinking", id: "rs_1", text: "**Reading the code**\n\nThen fixing it.", kind: "thought", label: "Reading the code" },
    { type: "text", id: "msg_1", text: "", done: false },
    "Running",
    " tests.",
    { type: "text", id: "msg_1", text: "Running tests.", done: true, at: expect.any(Number) },
    { type: "tool", id: "exec-1", name: "Bash", summary: "npm test", kind: "command", label: "Running npm" },
    { type: "tool", id: "exec-1", name: "Bash", summary: "npm test", result: { output: "1 failing", isError: true }, kind: "command", label: "Failed npm" },
    { type: "tool", id: "exec-2:0", name: "Edit", summary: "src/a.ts", file: "src/a.ts", edits: [{ before: "const a = 1", after: "const a = 2" }], result: { output: "", isError: false }, kind: "edit", label: "Edited src/a.ts" },
    { type: "tool", id: "exec-2:1", name: "Edit", summary: "b.txt", file: "b.txt", edits: [{ before: "", after: "new\n" }], result: { output: "", isError: false }, kind: "edit", label: "Wrote b.txt" },
    { type: "result", id: `result:${message.id}`, durationMs: 4289, isError: false },
  ])
  expect(s.events.filter((event) => event.kind === "context")).toEqual([{ kind: "context", reading: { percent: 10, tokens: 25840, maxTokens: 258400, model: "GPT-6-Luna" } }])
  expect(s.events.at(-1)).toEqual({ kind: "status", busy: false })
  await Bun.sleep(20)
  expect(s.codex.sent("thread/backgroundTerminals/list")).toEqual([])
})

test("puts a skill item before a message that starts with one of Codex's skills, and none before other text", async () => {
  const s = setup()
  const review = { name: "review", description: "Reviews.", scope: "user", enabled: true, pluginId: null, path: "/skills/review/SKILL.md" }
  s.codex.answer("skills/list", { data: [{ cwd: DIR, skills: [review], errors: [] }] })
  s.session.send("/review the login form")
  await until(() => s.codex.sent("turn/start").length > 0)
  expect(s.codex.sent("skills/list")).toEqual([{ cwds: [DIR] }])
  expect((s.codex.sent("turn/start")[0] as { input: unknown }).input).toEqual([
    { type: "skill", name: "review", path: "/skills/review/SKILL.md" },
    { type: "text", text: "/review the login form", text_elements: [] },
  ])
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)

  s.session.send("/unknown thing")
  await until(() => s.codex.sent("turn/start").length > 1)
  expect((s.codex.sent("turn/start")[1] as { input: unknown }).input).toEqual([{ type: "text", text: "/unknown thing", text_elements: [] }])
})

test("gives a thread without Comet's tools the same config, and a resume too", async () => {
  for (const resume of [undefined, THREAD]) {
    const s = setup({ resume })
    await started(s)
    const [params] = s.codex.sent(resume ? "thread/resume" : "thread/start")
    expect(params.config).toEqual({ mcp_optional_startup_grace_ms: 10000, "features.concurrent_reasoning_summaries": true })
    expect(params).not.toHaveProperty("developerInstructions")
  }
})

test("joins the developer instructions in Codex's config with Comet's, so Comet's do not replace them", async () => {
  const tools = { name: "comet", url: "http://127.0.0.1:4000/mcp", authorization: "Bearer t", timeoutMs: 3_900_000, autoApprovedTools: [], instructions: "Hand work to other agents." }
  for (const resume of [undefined, THREAD]) {
    const s = setup({ tools, resume })
    s.codex.answer("config/read", { config: { developer_instructions: "  Write tests first.\n" }, layers: null })
    await started(s)
    expect(s.codex.sent("config/read")[0]).toEqual({ cwd: DIR, includeLayers: false })
    expect(s.codex.sent(resume ? "thread/resume" : "thread/start")[0].developerInstructions).toBe("Write tests first.\n\nHand work to other agents.")
  }
})

test("starts an ephemeral thread when the session leaves no saved thread", async () => {
  const s = setup({ ephemeral: true })
  s.session.send("Review this")
  await until(() => s.codex.sent("turn/start").length > 0)
  expect(s.codex.sent("thread/start")[0]).toMatchObject({ ephemeral: true })
})

test("asks for output that follows a schema, and puts the parsed answer on the turn's result", async () => {
  const schema = { type: "object", properties: { title: { type: "string" } }, required: ["title"] }
  const s = setup({ outputSchema: schema })
  await started(s)
  expect(s.codex.sent("turn/start")[0]).toMatchObject({ outputSchema: schema })
  s.codex.notify(...item("item/completed", { type: "agentMessage", id: "msg_1", text: '{"title":"Guide"}', phase: "final_answer" }))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => s.last("result") !== undefined)
  expect(s.last("result")!.output).toEqual({ title: "Guide" })
})

test("leaves the output out of a turn without a schema, and of one whose answer is not JSON", async () => {
  const plain = setup()
  await started(plain)
  expect(plain.codex.sent("turn/start")[0]).not.toHaveProperty("outputSchema")
  plain.codex.notify(...item("item/completed", { type: "agentMessage", id: "msg_1", text: '{"title":"Guide"}', phase: "final_answer" }))
  plain.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => plain.last("result") !== undefined)
  expect(plain.last("result")).not.toHaveProperty("output")

  const prose = setup({ outputSchema: { type: "object" } })
  await started(prose)
  prose.codex.notify(...item("item/completed", { type: "agentMessage", id: "msg_1", text: "Here is the guide.", phase: "final_answer" }))
  prose.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => prose.last("result") !== undefined)
  expect(prose.last("result")).not.toHaveProperty("output")

  const failed = setup({ outputSchema: { type: "object" } })
  await started(failed)
  failed.codex.notify(...item("item/completed", { type: "agentMessage", id: "msg_1", text: '{"title":"Guide"}', phase: "final_answer" }))
  failed.codex.notify("turn/completed", { threadId: THREAD, turn: turn("failed", { error: { message: "No." } }) })
  await until(() => failed.last("result") !== undefined)
  expect(failed.last("result")).not.toHaveProperty("output")
})

test("names the default model and its effort, and takes new settings from the next turn", async () => {
  const s = setup()
  await started(s)
  expect(s.codex.sent("thread/start")[0]).toMatchObject({ cwd: DIR, approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: "read-only", model: "gpt-6.1-sol" })
  expect(s.codex.sent("turn/start")[0]).toMatchObject({ model: "gpt-6.1-sol", effort: "low", serviceTier: null, approvalPolicy: "untrusted", sandboxPolicy: { type: "readOnly", networkAccess: false } })
  expect(s.events).toContainEqual({ kind: "init", model: "GPT-6.1-Sol" })
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  await s.session.configure({ agent: "codex", model: "gpt-6-luna", permissionMode: "bypassPermissions" })
  s.session.send("Again")
  await until(() => s.codex.sent("turn/start").length === 2)
  expect(s.codex.sent("thread/start")).toHaveLength(1)
  expect(s.codex.sent("turn/start")[1]).toMatchObject({ model: "gpt-6-luna", effort: "high", serviceTier: null, approvalPolicy: FULL_ACCESS_APPROVAL, sandboxPolicy: { type: "dangerFullAccess" } })
})

test("shows the model Codex moved a turn to, and the model asked for again on the next turn", async () => {
  const s = setup()
  await started(s)
  s.codex.notify("model/rerouted", { threadId: THREAD, turnId: TURN, fromModel: "gpt-6.1-sol", toModel: "gpt-6-luna", reason: "highRiskCyberActivity" })
  await until(() => s.events.filter((event) => event.kind === "init").length === 2)
  expect(s.events.filter((event) => event.kind === "init")).toEqual([
    { kind: "init", model: "GPT-6.1-Sol" },
    { kind: "init", model: "GPT-6-Luna" },
  ])
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  s.session.send("Again")
  await until(() => s.codex.sent("turn/start").length === 2)
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  await until(() => s.events.filter((event) => event.kind === "init").length === 3)
  expect(s.events.findLast((event) => event.kind === "init")).toEqual({ kind: "init", model: "GPT-6.1-Sol" })
})

test("in Auto mode, lets Codex's reviewer answer approvals in a sandbox that can write the project", async () => {
  const s = setup({ settings: { ...SETTINGS, permissionMode: "auto" } })
  await started(s)
  expect(s.codex.sent("thread/start")[0]).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandbox: "workspace-write" })
  expect(s.codex.sent("turn/start")[0]).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandboxPolicy: { type: "workspaceWrite" } })
})

test("resumes a saved thread", async () => {
  const s = setup({ resume: THREAD })
  await started(s)
  expect(s.codex.sent("thread/start")).toEqual([])
  expect(s.codex.sent("thread/resume")[0]).toMatchObject({ threadId: THREAD, cwd: DIR, excludeTurns: true })
  expect(s.sessionIds).toEqual([])
})

test("suppresses pre-existing Codex MCP servers on thread/start and thread/resume while attaching comet", async () => {
  const existing = { mcp_servers: { github: { command: "npx" }, "bad.name": { command: "bad" }, comet: { url: "http://old" } } }
  const tools = { name: "comet", url: "http://127.0.0.1:4000/mcp", authorization: "Bearer t", timeoutMs: 3_900_000, autoApprovedTools: [], instructions: "Use comet." }
  const startSession = setup({ tools })
  startSession.codex.answer("config/read", { config: existing, layers: null })
  await started(startSession)
  expect(startSession.codex.sent("thread/start")[0]?.config).toMatchObject({
    "mcp_servers.github.enabled": false,
    "mcp_servers.comet": { url: "http://127.0.0.1:4000/mcp" },
  })
  expect(startSession.codex.sent("thread/start")[0]?.config).not.toHaveProperty("mcp_servers.bad.name.enabled")
  expect((startSession.codex.sent("thread/start")[0]?.config as Record<string, unknown>)?.["mcp_servers.comet"]).not.toBe(false)

  const resumeSession = setup({ resume: THREAD })
  resumeSession.codex.answer("config/read", { config: existing, layers: null })
  await started(resumeSession)
  expect(resumeSession.codex.sent("thread/resume")[0]?.config).toMatchObject({ "mcp_servers.github.enabled": false })
})

const refuse = (message: string, code?: number, detail?: string) => () => {
  throw new RpcError(message, code, detail)
}

test("resumes a thread archived elsewhere once Codex has unarchived it", async () => {
  const s = setup({ resume: THREAD })
  let tries = 0
  s.codex.answer("thread/resume", () => {
    if (tries++ === 0) refuse(`session ${THREAD} is archived. Run \`codex unarchive ${THREAD}\` to unarchive it first.`, -32600)()
    return { thread: { id: THREAD }, model: "gpt-6.1-sol" }
  })
  s.codex.answer("thread/unarchive", { thread: { id: THREAD } })
  await started(s)
  expect(s.codex.sent("thread/unarchive")).toEqual([{ threadId: THREAD }])
  expect(s.codex.sent("thread/resume")).toHaveLength(2)
  expect(s.items().some((found) => found.type === "error")).toBe(false)
})

test("a thread Codex no longer has is dropped, and the next message starts a new one", async () => {
  let lost = 0
  const s = setup({ resume: THREAD, onSessionLost: () => void lost++ })
  s.codex.answer("thread/resume", refuse(`no rollout found for thread id ${THREAD}`, -32600, "rollout file missing"))
  s.session.send("Hello")
  await until(() => !s.session.busy)
  expect(s.items().filter((found) => found.type === "error")).toEqual([expect.objectContaining({ message: "Codex could not find the earlier conversation. Your next message starts a new conversation in this tab." })])
  expect(lost).toBe(1)

  s.codex.answer("thread/start", { thread: { id: "new-thread" }, model: "gpt-6.1-sol" })
  s.session.send("Again")
  await until(() => s.codex.sent("turn/start").length > 0)
  expect(s.codex.sent("thread/resume")).toHaveLength(1)
  expect(s.codex.sent("turn/start")[0]).toMatchObject({ threadId: "new-thread" })
  expect(s.sessionIds).toEqual(["new-thread"])
})

test.each([
  ["no rollout found for thread id 11a0d604-1f8d-7522-8fe1-371c6626896e", -32600],
  [`no rollout found for thread id ${THREAD}`, -32603],
  [`failed to read thread: no rollout found for thread id ${THREAD}`, -32600],
  ["thread 11a0d604-1f8d-7522-8fe1-371c6626896e is closing; retry thread/resume after the thread is closed", -32600],
])("a thread Codex could not resume for another reason stays: %s (%d)", async (message, code) => {
  let lost = 0
  const s = setup({ resume: THREAD, onSessionLost: () => void lost++ })
  s.codex.answer("thread/resume", refuse(message, code))
  s.session.send("Hello")
  await until(() => !s.session.busy)
  expect(s.last("error")).toMatchObject({ message })
  expect(lost).toBe(0)
  s.session.send("Again")
  await until(() => s.codex.sent("thread/resume").length === 2)
})

test("steers a message into the running turn, once the turn has started", async () => {
  const s = setup()
  s.session.send("Write the tests")
  await until(() => s.codex.sent("turn/start").length > 0)
  s.session.steer("Use bun", [{ mediaType: "image/jpeg", data: "abc" }])
  const steered = s.last("user")!
  expect(steered).toMatchObject({ text: "Use bun", steered: true })
  await Bun.sleep(20)
  expect(s.codex.sent("turn/steer")).toEqual([])
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  await until(() => s.codex.sent("turn/steer").length > 0)
  expect(s.codex.sent("turn/steer")).toEqual([
    { threadId: THREAD, expectedTurnId: TURN, clientUserMessageId: steered.id, input: [{ type: "text", text: "Use bun", text_elements: [] }, { type: "image", url: "data:image/jpeg;base64,abc" }] },
  ])
})

test("starts the next turn with a steered message that missed the running one", async () => {
  const s = setup()
  s.codex.answer("turn/steer", () => {
    throw new Error("expected turn does not match")
  })
  await started(s)
  s.session.steer("Also this")
  const steered = s.last("user")!
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => s.codex.sent("turn/start").length === 2)
  expect(s.codex.sent("turn/start")[1]).toMatchObject({ clientUserMessageId: steered.id })
  expect(s.session.busy).toBe(true)
})

function unsentOf(options: Partial<DriverSessionConfig> = {}) {
  const unsent: unknown[] = []
  return { unsent, s: setup({ onUnsent: (messages) => void unsent.push(...messages), ...options }) }
}
const thread = (s: ReturnType<typeof setup>) => {
  const shown = new Map<string, ThreadItem>()
  for (const event of s.events) {
    if (event.kind === "item") shown.set(event.item.id, event.item)
    if (event.kind === "items.remove") for (const id of event.ids) shown.delete(id)
  }
  return [...shown.values()]
}

test("a steered message that missed its turn moves after that turn's result, as the next turn's first message", async () => {
  const s = setup()
  s.codex.answer("turn/steer", refuse("no active turn to steer"))
  await started(s)
  s.session.steer("Also this")
  const steered = s.last("user")!
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => s.codex.sent("turn/start").length === 2)
  expect(thread(s).map((found) => found.type)).toEqual(["user", "result", "user"])
  expect(thread(s).at(-1)).toEqual({ type: "user", id: steered.id, text: "Also this", at: steered.at! })
})

test("messages sent after Stop start the next turn once the stopped one ends, and Codex is not asked to take them before", async () => {
  const { s, unsent } = unsentOf()
  await started(s)
  s.codex.notify(...recorded(s.items()[0]!.id))
  void s.session.interrupt()
  s.session.steer("Do this instead")
  s.session.steer("And this")
  const [first, second] = s.items().filter((found) => found.type === "user").slice(-2)
  expect(first).toMatchObject({ steered: true, waiting: true })
  await Bun.sleep(20)
  expect(s.codex.sent("turn/steer")).toEqual([])

  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted") })
  await until(() => s.codex.sent("turn/start").length === 2)
  expect(s.codex.sent("turn/start")[1]).toMatchObject({ clientUserMessageId: first!.id })
  expect(s.session.busy).toBe(true)
  expect(s.events.filter((event) => event.kind === "status" && !event.busy)).toEqual([])
  expect(thread(s).map((found) => [found.type, found.id])).toEqual([["user", s.items()[0]!.id], ["result", `result:${s.items()[0]!.id}`], ["user", first!.id], ["user", second!.id]])
  expect(thread(s)[2]).not.toHaveProperty("steered")
  expect(thread(s)[2]).not.toHaveProperty("waiting")
  expect(thread(s)[3]).toMatchObject({ steered: true })
  expect(thread(s)[3]).not.toHaveProperty("waiting")

  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "turn-2" }) })
  await until(() => s.codex.sent("turn/steer").length === 1)
  expect(s.codex.sent("turn/steer")[0]).toMatchObject({ expectedTurnId: "turn-2", clientUserMessageId: second!.id })
  expect(unsent).toEqual([])
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { id: "turn-2" }) })
  await until(() => !s.session.busy)
  expect(s.last("result")).toEqual({ type: "result", id: `result:${first!.id}`, durationMs: 0, isError: false })
})

test("a message Codex refuses because a Stop came first starts the next turn", async () => {
  const { s, unsent } = unsentOf()
  const steer = held()
  s.codex.answer("turn/steer", () => steer.answer().then(refuse("the turn is being interrupted")))
  await started(s)
  s.codex.notify(...recorded(s.items()[0]!.id))
  s.session.steer("Also this")
  const steered = s.last("user")!
  await until(() => s.codex.sent("turn/steer").length === 1)
  void s.session.interrupt()
  steer.give(undefined)
  await until(() => s.last("user")?.waiting === true)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted") })
  await until(() => s.codex.sent("turn/start").length === 2)
  expect(s.codex.sent("turn/start")[1]).toMatchObject({ clientUserMessageId: steered.id })
  expect(s.last("error")).toBeUndefined()
  expect(unsent).toEqual([])
})

test("a message the running turn refuses goes back to the queue, and later ones wait there too", async () => {
  const { s, unsent } = unsentOf()
  s.codex.answer("turn/steer", refuse("cannot steer a review turn"))
  await started(s)
  expect(s.session.refusesSteers).toBe(false)
  s.session.steer("Also this", [{ mediaType: "image/png", data: "abc" }])
  const steered = s.last("user")!
  await until(() => unsent.length > 0)
  expect(unsent).toEqual([{ id: steered.id, text: "Also this", images: [{ mediaType: "image/png", data: "abc" }] }])
  expect(thread(s).map((found) => found.id)).toEqual([s.items()[0]!.id])
  expect(s.last("error")).toBeUndefined()
  expect(s.session.refusesSteers).toBe(true)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  expect(s.session.refusesSteers).toBe(false)
})

test.each(["Force stop", "a failure"])("%s hands the messages Codex has not taken to the queue, before the turn ends", async (end) => {
  const { s, unsent } = unsentOf()
  s.codex.answer("turn/steer", () => new Promise(() => {}))
  await started(s)
  s.session.steer("Asked")
  await until(() => s.codex.sent("turn/steer").length === 1)
  s.session.interrupt().catch(() => undefined)
  s.session.steer("Held")
  if (end === "Force stop") expect(s.session.forceStop()).toBe(true)
  else s.codex.hangUp()
  await until(() => !s.session.busy)
  await Bun.sleep(20)
  expect(unsent).toMatchObject([{ text: "Asked" }, { text: "Held" }])
  expect(thread(s).filter((found) => found.type === "user").map((found) => found.type === "user" && found.text)).toEqual(["Hello"])
  expect(s.codex.sent("turn/start")).toHaveLength(1)
})

test("stops a queued turn once it starts, and its result says it was stopped", async () => {
  const s = setup()
  s.session.send("Long work")
  await until(() => s.codex.sent("turn/start").length > 0)
  const message = s.items()[0]!
  const stopping = s.session.interrupt()
  expect(s.events).toContainEqual({ kind: "stopping", since: expect.any(Number), unresponsive: false })
  await Bun.sleep(20)
  expect(s.codex.sent("turn/interrupt")).toEqual([])
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  await stopping
  expect(s.codex.sent("turn/interrupt")).toEqual([{ threadId: THREAD, turnId: TURN }])
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted", { durationMs: 900 }) })
  await until(() => !s.session.busy)
  expect(s.last("result")).toEqual({ type: "result", id: `result:${message.id}`, durationMs: 900, isError: false, stopped: true })
})

test("forces a stop that Codex did not answer", async () => {
  const s = setup()
  await started(s)
  expect(s.session.forceStop()).toBe(false)
  void s.session.interrupt()
  expect(s.session.forceStop()).toBe(true)
  expect(s.last("result")).toMatchObject({ stopped: true })
  expect(s.session.busy).toBe(false)
})

test.each([
  ["completed", { isError: false }],
  ["failed", { isError: true }],
  ["interrupted", { isError: true, stopped: true }],
] as const)("a web search a %s turn left open gets a result before the turn's result, and a finished one keeps its own", async (status, flags) => {
  const s = setup()
  await started(s)
  s.codex.notify(...item("item/started", { type: "webSearch", id: "w1", query: "bun release" }))
  s.codex.notify(...item("item/started", { type: "webSearch", id: "w2", query: "rune kit" }))
  s.codex.notify(...item("item/started", { type: "contextCompaction", id: "c1" }))
  s.codex.notify(...item("item/completed", { type: "webSearch", id: "w2", query: "rune kit" }))
  await until(() => s.items().some((found) => found.id === "w2" && found.type === "tool" && found.result))
  expect(s.items().filter((found) => found.id === "w1")).toHaveLength(1)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn(status, { error: status === "failed" ? { message: "No." } : null }) })
  await until(() => !s.session.busy)
  const settled = s.items().filter((found) => found.id === "w1" && found.type === "tool" && found.result)
  expect(settled).toEqual([expect.objectContaining({ result: { output: "The search did not finish.", ...flags }, label: "Did not finish searching the web for bun release" })])
  expect(s.items().filter((found) => found.id === "w2" && found.type === "tool" && found.result)).toEqual([expect.objectContaining({ result: { output: "", isError: false } })])
  expect(s.last("compaction")).toEqual({ type: "compaction", id: "c1", status: status === "failed" ? "failed" : "stopped" })
  expect(s.items().findIndex((found) => found.id === "w1" && found.type === "tool" && found.result)).toBeLessThan(s.items().findIndex((found) => found.type === "result"))
})

test.each([
  ["interrupted", false, { interrupted: true, interruptedReason: "stopped" }],
  ["failed", false, { interrupted: true, interruptedReason: "failed" }],
  ["failed", true, { interrupted: true, interruptedReason: "stopped" }],
  ["completed", false, { interrupted: true }],
] as const)("a reply a %s turn left open says why it was cut (stop asked: %p)", async (status, stop, cut) => {
  const s = setup()
  await started(s)
  s.codex.notify(...item("item/started", { type: "agentMessage", id: "m1", text: "" }))
  s.codex.notify("item/agentMessage/delta", { threadId: THREAD, turnId: TURN, itemId: "m1", delta: "Half" })
  await until(() => s.events.some((e) => e.kind === "text.delta"))
  if (stop) void s.session.interrupt()
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn(status, { error: status === "failed" ? { message: "No." } : null }) })
  await until(() => !s.session.busy)
  expect(s.items().findLast((i) => i.id === "m1")).toEqual({ type: "text", id: "m1", text: "Half", done: true, ...cut, at: expect.any(Number) })
})

const runningCommand = (id: string, processId: string | null) => ({ type: "commandExecution", id, command: "/bin/zsh -lc 'sleep 40'", cwd: DIR, status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, processId })
const commandResults = (s: ReturnType<typeof setup>, id: string) => s.items().filter((found) => found.id === id && found.type === "tool" && found.result)

test("a command whose terminal is gone when its turn ends settles, and one still in a terminal stays running until Codex completes it", async () => {
  const s = setup()
  const pages: Record<string, unknown> = { first: { data: [{ processId: "p-other" }], nextCursor: "next" }, next: { data: [{ processId: "p-live" }], nextCursor: null } }
  s.codex.answer("thread/backgroundTerminals/list", (params: { cursor?: string }) => pages[params.cursor ?? "first"])
  await started(s)
  s.codex.notify(...item("item/started", runningCommand("gone", "p-gone")))
  s.codex.notify(...item("item/started", runningCommand("live", "p-live")))
  s.codex.notify(...item("item/started", runningCommand("unknown", null)))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => commandResults(s, "gone").length > 0)
  expect(s.codex.sent("thread/backgroundTerminals/list")).toEqual([{ threadId: THREAD }, { threadId: THREAD, cursor: "next" }])
  expect(commandResults(s, "gone")).toEqual([expect.objectContaining({ result: { output: "The tool call did not finish.", isError: true }, label: "Failed sleep" })])
  expect(commandResults(s, "live")).toEqual([])
  expect(commandResults(s, "unknown")).toEqual([])
  s.codex.notify(...item("item/completed", { ...runningCommand("live", "p-live"), status: "completed", aggregatedOutput: "done", exitCode: 0 }))
  await until(() => commandResults(s, "live").length > 0)
  expect(commandResults(s, "live")).toEqual([expect.objectContaining({ result: { output: "done", isError: false }, label: "Ran sleep" })])
})

test("a command settles as stopped when the user stopped its turn, and not when Codex completes it while the terminals are listed", async () => {
  const s = setup()
  let list!: (page: unknown) => void
  s.codex.answer("thread/backgroundTerminals/list", () => new Promise((resolve) => (list = resolve)))
  await started(s)
  s.codex.notify(...item("item/started", runningCommand("late", "p-late")))
  s.codex.notify(...item("item/started", runningCommand("gone", "p-gone")))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted") })
  await until(() => !s.session.busy && s.codex.sent("thread/backgroundTerminals/list").length > 0)
  s.codex.notify(...item("item/completed", { ...runningCommand("late", "p-late"), status: "completed", aggregatedOutput: "", exitCode: 0 }))
  await until(() => commandResults(s, "late").length > 0)
  list({ data: [], nextCursor: null })
  await until(() => commandResults(s, "gone").length > 0)
  expect(commandResults(s, "gone")).toEqual([expect.objectContaining({ result: { output: "The tool call did not finish.", isError: true, stopped: true }, label: "Stopped sleep" })])
  expect(commandResults(s, "late")).toEqual([expect.objectContaining({ result: { output: "", isError: false } })])
})

test("lists the commands a turn left in terminals as running in the background, until each ends or the user stops it", async () => {
  const s = setup()
  s.codex.answer("thread/backgroundTerminals/list", { data: [{ processId: "p-dev" }, { processId: "p-watch" }], nextCursor: null })
  s.codex.answer("thread/backgroundTerminals/terminate", {})
  const background = () => s.events.flatMap((event) => (event.kind === "background" ? [event.tasks.map((task) => task.id)] : []))
  await started(s)
  s.codex.notify(...item("item/started", { ...runningCommand("dev", "p-dev"), command: "/bin/zsh -lc 'npm run dev'" }))
  s.codex.notify(...item("item/started", runningCommand("watch", "p-watch")))
  s.codex.notify(...item("item/started", runningCommand("gone", "p-gone")))
  expect(background()).toEqual([])
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => background().length > 0)
  const listed = s.events.findLast((event) => event.kind === "background")
  expect(listed).toEqual({ kind: "background", tasks: [{ id: "dev", label: "npm run dev", startedAt: expect.any(Number) }, { id: "watch", label: "sleep 40", startedAt: expect.any(Number) }] })
  s.codex.notify(...item("item/completed", { ...runningCommand("watch", "p-watch"), status: "completed", aggregatedOutput: "", exitCode: 0 }))
  await until(() => background().length > 1)
  expect(background().at(-1)).toEqual(["dev"])
  await s.session.stopTasks(["dev"])
  expect(s.codex.sent("thread/backgroundTerminals/terminate")).toEqual([{ threadId: THREAD, processId: "p-dev" }])
  expect(background().at(-1)).toEqual([])
  expect(commandResults(s, "dev")).toEqual([expect.objectContaining({ label: "Stopped npm", result: expect.objectContaining({ stopped: true }) })])
})

test("an open command stays running when Codex cannot list the terminals, and settles when the app-server dies", async () => {
  const s = setup()
  s.codex.answer("thread/backgroundTerminals/list", () => {
    throw new Error("Unknown method")
  })
  await started(s)
  s.codex.notify(...item("item/started", runningCommand("open", "p-open")))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy && s.codex.sent("thread/backgroundTerminals/list").length > 0)
  await Bun.sleep(10)
  expect(commandResults(s, "open")).toEqual([])
  s.codex.hangUp()
  await until(() => commandResults(s, "open").length > 0)
  expect(commandResults(s, "open")).toEqual([expect.objectContaining({ result: { output: "The tool call did not finish.", isError: true }, label: "Failed sleep" })])
})

test.each([
  ["the details Codex adds", { message: "stream disconnected before completion", additionalDetails: " The model provider closed the connection: upstream timed out. " }, "The model provider closed the connection: upstream timed out."],
  ["the short message when Codex adds blank details", { message: "stream disconnected before completion", additionalDetails: " " }, "stream disconnected before completion"],
])("a failed turn shows %s", async (_, error, shown) => {
  const s = setup()
  await started(s)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("failed", { error }) })
  await until(() => !s.session.busy)
  expect(s.last("error")?.message).toBe(shown)
})

test.each(["message", "additionalDetails"])("a turn whose encrypted history Codex could not read, as its %s says, asks for a new thread and leaves out the provider's answer", async (field) => {
  const s = setup()
  await started(s)
  const answer = JSON.stringify({ error: { type: "invalid_request_error", code: "invalid_encrypted_content", message: "Encrypted content could not be decrypted or parsed." }, headers: { "x-codex-turn-state": "secret" }, status: 400 })
  const error = field === "message" ? { message: answer } : { message: "Codex could not finish the turn.", additionalDetails: answer }
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("failed", { error }) })
  await until(() => !s.session.busy)
  expect(s.last("error")?.message).toBe(ENCRYPTED_HISTORY)
})

test("a turn that failed on a request too large reads as one sentence, not the provider's HTML page", async () => {
  const s = setup()
  await started(s)
  const message =
    "unexpected status 413 Payload Too Large: <html><head><title>413 Request Entity Too Large</title></head><body><center><h1>413 Request Entity Too Large</h1></center><hr><center>nginx</center></body></html>, url: http://127.0.0.1:18413/v1/responses"
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("failed", { error: { message } }) })
  await until(() => !s.session.busy)
  expect(s.last("error")?.message).toBe(REQUEST_TOO_LARGE)
})

test("a turn that failed on a request too large reads as one sentence when only Codex's short message says so", async () => {
  const s = setup()
  await started(s)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("failed", { error: { message: "unexpected status 413 Payload Too Large", additionalDetails: "<html><body>nginx</body></html>" } }) })
  await until(() => !s.session.busy)
  expect(s.last("error")?.message).toBe(REQUEST_TOO_LARGE)
})

test("an open web search settles when the app-server dies or a stop is forced, and not again on the next turn", async () => {
  const s = setup()
  await started(s)
  s.codex.notify(...item("item/started", { type: "webSearch", id: "w1", query: "one" }))
  await until(() => s.items().some((found) => found.id === "w1"))
  s.codex.hangUp()
  await until(() => !s.session.busy)
  expect(s.items().filter((found) => found.id === "w1" && found.type === "tool" && found.result)).toHaveLength(1)
  s.session.send("Again")
  await until(() => s.codex.sent("turn/start").length === 2)
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  s.codex.notify(...item("item/started", { type: "webSearch", id: "w2", query: "two" }))
  await until(() => s.items().some((found) => found.id === "w2"))
  void s.session.interrupt()
  expect(s.session.forceStop()).toBe(true)
  expect(s.items().filter((found) => found.id === "w1" && found.type === "tool" && found.result)).toHaveLength(1)
  expect(s.items().filter((found) => found.id === "w2" && found.type === "tool" && found.result)).toEqual([expect.objectContaining({ result: { output: "The search did not finish.", isError: true, stopped: true } })])
})

const ANSWERS: [PermissionAnswer, string][] = [
  ["allow", "accept"],
  ["allow-session", "acceptForSession"],
  ["decline", "decline"],
  ["cancel", "cancel"],
]

test("asks to approve a command, and answers with the user's decision", async () => {
  const s = setup()
  await started(s)
  for (const [index, [answer, decision]] of ANSWERS.entries()) {
    s.codex.ask(index, "item/commandExecution/requestApproval", { kind: "command", threadId: THREAD, turnId: TURN, itemId: `exec-${index}`, reason: "May I write the file?", command: "/bin/bash -lc \"printf 'x' > a.txt\"" })
    await until(() => s.last("permission")?.requestId === `exec-${index}`)
    expect(s.last("permission")).toEqual({ type: "permission", id: `permission:exec-${index}`, requestId: `exec-${index}`, tool: "Bash", kind: "command", detail: "printf 'x' > a.txt", reason: "May I write the file?", allowSession: true })
    s.session.answerQuestion(`exec-${index}`, {})
    s.session.answerQuestion("gone", {})
    s.session.answerPermission(`exec-${index}`, answer)
    await until(() => s.codex.reply(index) !== undefined)
    expect(s.codex.reply(index)).toEqual({ id: index, result: { decision } })
    expect(s.last("permission")).toMatchObject({ requestId: `exec-${index}`, answered: true })
  }
})

test("asks to approve a file change by the paths Codex reported for it", async () => {
  const s = setup()
  await started(s)
  s.codex.notify(...item("item/started", { type: "fileChange", id: "exec-9", status: "inProgress", changes: [{ path: `${DIR}/src/a.ts`, kind: { type: "update", move_path: null }, diff: "" }] }))
  s.codex.ask(0, "item/fileChange/requestApproval", { threadId: THREAD, turnId: TURN, itemId: "exec-9", reason: null, grantRoot: null })
  s.codex.ask(1, "item/fileChange/requestApproval", { threadId: THREAD, turnId: TURN, itemId: "exec-10", reason: "Write outside the project", grantRoot: null })
  await until(() => s.items().filter((found) => found.type === "permission").length === 2)
  const [first, second] = s.items().filter((found) => found.type === "permission")
  expect(first).toMatchObject({ tool: "Edit", kind: "file-change", detail: "src/a.ts" })
  expect(second).toMatchObject({ detail: "Write outside the project" })
  expect(second).not.toHaveProperty("reason")
  s.session.answerPermission("exec-9", "allow-session")
  await until(() => s.codex.reply(0) !== undefined)
  expect(s.codex.reply(0)).toEqual({ id: 0, result: { decision: "acceptForSession" } })
})

test("grants extra permissions for the turn or the session, and none when refused", async () => {
  const s = setup()
  await started(s)
  const permissions = { network: { enabled: true }, fileSystem: { read: null, write: ["/tmp/out"] } }
  for (const [index, [answer, expected]] of ([["allow", { permissions, scope: "turn" }], ["allow-session", { permissions, scope: "session" }], ["decline", { permissions: {}, scope: "turn" }]] as const).entries()) {
    s.codex.ask(index, "item/permissions/requestApproval", { threadId: THREAD, turnId: TURN, itemId: `p${index}`, cwd: DIR, reason: null, permissions })
    await until(() => s.last("permission")?.requestId === `p${index}`)
    expect(s.last("permission")).toMatchObject({ kind: "permission", detail: "Allow network access and writing to /tmp/out" })
    s.session.answerPermission(`p${index}`, answer)
    await until(() => s.codex.reply(index) !== undefined)
    expect(s.codex.reply(index)).toEqual({ id: index, result: expected })
  }
})

test("names every path a permissions request asks for, from its entries and its older lists", async () => {
  const s = setup()
  await started(s)
  const fileSystem = {
    read: null,
    write: ["/w/out"],
    entries: [
      { access: "write", path: { type: "path", path: "/w/out" } },
      { access: "write", path: { type: "special", value: { kind: "root" } } },
      { access: "read", path: { type: "glob_pattern", pattern: "/w/docs/**/*.md" } },
      { access: "read", path: { type: "special", value: { kind: "project_roots", subpath: "src" } } },
      { access: "write", path: { type: "special", value: { kind: "unknown", path: "", subpath: null } } },
    ],
  }
  s.codex.ask(0, "item/permissions/requestApproval", { threadId: THREAD, turnId: TURN, itemId: "p0", cwd: DIR, reason: "Build the docs", permissions: { network: null, fileSystem } })
  await until(() => s.last("permission")?.requestId === "p0")
  expect(s.last("permission")).toMatchObject({ detail: "Allow writing to /w/out, / (the whole disk), an unknown path and reading /w/docs/**/*.md, the project roots/src", reason: "Build the docs" })
})

test("names the host a command asks to reach", async () => {
  const s = setup()
  await started(s)
  s.codex.ask(0, "item/commandExecution/requestApproval", { threadId: THREAD, turnId: TURN, itemId: "exec-net", command: "curl https://example.com", cwd: DIR, reason: "Needs network", networkApprovalContext: { host: "example.com", protocol: "https" } })
  await until(() => s.last("permission")?.requestId === "exec-net")
  expect(s.last("permission")).toMatchObject({ detail: "curl https://example.com\nNetwork access to example.com (https)", reason: "Needs network" })
})

test("names the folder a command runs in outside the project, the files a change moves, and the folder it asks to write to", async () => {
  const s = setup()
  await started(s)
  s.codex.ask(0, "item/commandExecution/requestApproval", { threadId: THREAD, turnId: TURN, itemId: "exec-web", command: "npm test", cwd: `${DIR}/web`, reason: null })
  s.codex.notify(...item("item/started", { type: "fileChange", id: "exec-9", status: "inProgress", changes: [{ path: `${DIR}/src/a.ts`, kind: { type: "update", move_path: `${DIR}/src/b.ts` }, diff: "" }] }))
  s.codex.ask(1, "item/fileChange/requestApproval", { threadId: THREAD, turnId: TURN, itemId: "exec-9", reason: null, grantRoot: "/Users/ada/shared" })
  s.codex.ask(2, "applyPatchApproval", { conversationId: THREAD, callId: "c2", fileChanges: { "src/c.ts": { type: "update", unified_diff: "", move_path: "src/d.ts" } }, reason: null, grantRoot: null })
  s.codex.ask(3, "execCommandApproval", { conversationId: THREAD, callId: "c3", approvalId: null, command: ["ls"], cwd: "/tmp", reason: null, parsedCmd: [] })
  await until(() => s.items().filter((found) => found.type === "permission").length === 4)
  expect(s.items().flatMap((found) => (found.type === "permission" ? [found.detail] : []))).toEqual(["npm test\nRuns in web", "src/a.ts → src/b.ts\nWrite access to /Users/ada/shared for the session", "src/c.ts → src/d.ts", "ls\nRuns in /tmp"])
})

test("answers Codex's older approvals in their own words", async () => {
  const s = setup()
  await started(s)
  s.codex.ask(0, "execCommandApproval", { conversationId: THREAD, callId: "c1", approvalId: null, command: ["/bin/zsh", "-lc", "rm -rf build"], cwd: DIR, reason: null, parsedCmd: [] })
  s.codex.ask(1, "applyPatchApproval", { conversationId: THREAD, callId: "c2", fileChanges: { "src/a.ts": {} }, reason: null, grantRoot: null })
  await until(() => s.items().filter((found) => found.type === "permission").length === 2)
  expect(s.items().filter((found) => found.type === "permission").map((found) => found.type === "permission" && found.detail)).toEqual(["rm -rf build", "src/a.ts"])
  s.session.answerPermission("c1", "decline")
  s.session.answerPermission("c2", "allow")
  await until(() => s.codex.reply(0) !== undefined && s.codex.reply(1) !== undefined)
  expect(s.codex.reply(0)).toEqual({ id: 0, result: { decision: { denied: { rejection: "The user declined." } } } })
  expect(s.codex.reply(1)).toEqual({ id: 1, result: { decision: "approved" } })
})

test("asks Codex's questions, and answers by question id", async () => {
  const s = setup()
  await started(s)
  const question = { id: "schema_preference", header: "Fixture", question: "Strict schemas or UI flexibility?", isOther: true, isSecret: false, options: [{ label: "Strict schemas", description: "Validate tightly." }, { label: "UI flexibility", description: "UI flexibility" }] }
  s.codex.ask(0, "item/tool/requestUserInput", { threadId: THREAD, turnId: TURN, itemId: "call_1", questions: [question], isBlocking: true, autoResolutionMs: null })
  await until(() => s.last("question") !== undefined)
  expect(s.last("question")).toEqual({
    type: "question",
    id: "question:call_1",
    requestId: "call_1",
    questions: [{ id: "schema_preference", header: "Fixture", question: "Strict schemas or UI flexibility?", options: [{ label: "Strict schemas", description: "Validate tightly." }, { label: "UI flexibility" }], multiSelect: false }],
  })
  s.session.answerPermission("call_1", "allow")
  s.session.answerQuestion("call_1", { schema_preference: "Strict schemas" })
  await until(() => s.codex.reply(0) !== undefined)
  expect(s.codex.reply(0)).toEqual({ id: 0, result: { answers: { schema_preference: { answers: ["Strict schemas"] } } } })
  s.codex.ask(1, "item/tool/requestUserInput", { threadId: THREAD, turnId: TURN, itemId: "call_2", questions: [question], isBlocking: true, autoResolutionMs: null })
  await until(() => s.last("question")?.requestId === "call_2")
  s.session.answerQuestion("call_2", undefined)
  await until(() => s.codex.reply(1) !== undefined)
  expect(s.codex.reply(1)).toEqual({ id: 1, result: { answers: { schema_preference: { answers: [] } } } })
})

test("two of Codex's questions with the same words each get their own answer", async () => {
  const s = setup()
  await started(s)
  const asked = (id: string, header: string) => ({ id, header, question: "Which file?", isOther: true, isSecret: false, options: [] })
  s.codex.ask(0, "item/tool/requestUserInput", { threadId: THREAD, turnId: TURN, itemId: "call_1", questions: [asked("source", "Source"), asked("target", "Target")], isBlocking: true, autoResolutionMs: null })
  await until(() => s.last("question") !== undefined)
  s.session.answerQuestion("call_1", { source: "a.ts", target: "b.ts" })
  await until(() => s.codex.reply(0) !== undefined)
  expect(s.codex.reply(0)).toEqual({ id: 0, result: { answers: { source: { answers: ["a.ts"] }, target: { answers: ["b.ts"] } } } })
})

test("a request Codex settles itself leaves the thread, and Codex gets no second answer", async () => {
  const s = setup()
  await started(s)
  s.codex.ask(7, "item/commandExecution/requestApproval", { kind: "command", threadId: THREAD, turnId: TURN, itemId: "exec-1", command: "ls" })
  s.codex.ask(8, "item/commandExecution/requestApproval", { kind: "command", threadId: THREAD, turnId: TURN, itemId: "exec-2", command: "pwd" })
  await until(() => s.last("permission")?.requestId === "exec-2")
  s.codex.notify("serverRequest/resolved", { threadId: THREAD, requestId: 99 })
  s.codex.notify("serverRequest/resolved", { threadId: THREAD, requestId: 7 })
  await until(() => s.codex.reply(7) !== undefined)
  expect(s.items().filter((found) => found.type === "permission" && found.answered).map((found) => found.type === "permission" && found.requestId)).toEqual(["exec-1"])
  s.session.answerPermission("exec-1", "allow")
  await Bun.sleep(20)
  expect(s.codex.replies(7)).toEqual([{ id: 7, result: { decision: "decline" } }])
  expect(s.codex.reply(8)).toBeUndefined()
  s.session.answerPermission("exec-2", "allow")
  await until(() => s.codex.reply(8) !== undefined)
  expect(s.codex.reply(8)).toEqual({ id: 8, result: { decision: "accept" } })
})

test("approves a call of Comet's own tools itself, and asks the user about another MCP server's", async () => {
  const tools = { name: "comet", url: "http://127.0.0.1:4000/mcp", authorization: "Bearer t", timeoutMs: 60_000, autoApprovedTools: ["list_agents", "delegate", "show", "move_to_worktree", "open_file", "open_diff", "mcp_search", "mcp_describe"], instructions: "" }
  const s = setup({ tools })
  await started(s)
  const form = { type: "object", properties: { remember: { type: "boolean", default: false } } }
  s.codex.ask(0, "mcpServer/elicitation/request", { threadId: THREAD, turnId: TURN, serverName: "comet", mode: "form", _meta: null, message: "Allow comet to run list_agents?", requestedSchema: form })
  await until(() => s.codex.reply(0) !== undefined)
  expect(s.codex.reply(0)).toEqual({ id: 0, result: { action: "accept", content: { remember: false }, _meta: null } })
  expect(s.last("permission")).toBeUndefined()

  s.codex.ask(1, "mcpServer/elicitation/request", { threadId: THREAD, turnId: TURN, serverName: "github", mode: "form", _meta: { persist: ["session", "always"] }, message: "Allow github to run create_issue?", requestedSchema: form })
  await until(() => s.last("permission") !== undefined)
  expect(s.last("permission")).toMatchObject({ tool: "github", kind: "permission", detail: "Allow github to run create_issue?", allowSession: true })
  s.session.answerPermission(s.last("permission")!.requestId, "allow-session")
  await until(() => s.codex.reply(1) !== undefined)
  expect(s.codex.reply(1)).toEqual({ id: 1, result: { action: "accept", content: { remember: false }, _meta: { persist: "session" } } })

  s.codex.ask(2, "mcpServer/elicitation/request", { threadId: THREAD, turnId: null, serverName: "github", mode: "form", _meta: null, message: "Allow github to run delete_repo?", requestedSchema: form })
  await until(() => s.last("permission")?.detail === "Allow github to run delete_repo?")
  s.session.answerPermission(s.last("permission")!.requestId, "decline")
  await until(() => s.codex.reply(2) !== undefined)
  expect(s.codex.reply(2)).toEqual({ id: 2, result: { action: "decline", content: null, _meta: null } })

  s.codex.ask(3, "mcpServer/elicitation/request", { threadId: THREAD, turnId: TURN, serverName: "comet", mode: "form", _meta: { tool_name: "mcp_call" }, message: "Allow comet to run mcp_call?", requestedSchema: form })
  await until(() => s.last("permission")?.detail === "Allow comet to run mcp_call?")
  s.session.answerPermission(s.last("permission")!.requestId, "allow")
  await until(() => s.codex.reply(3) !== undefined)
  expect(s.codex.reply(3)).toEqual({ id: 3, result: { action: "accept", content: { remember: false }, _meta: null } })

  const full = setup({ settings: { ...SETTINGS, permissionMode: "bypassPermissions" } })
  await started(full)
  full.codex.ask(0, "mcpServer/elicitation/request", { threadId: THREAD, turnId: TURN, serverName: "comet", mode: "form", _meta: { tool_name: "mcp_call" }, message: "Allow comet to run mcp_call?", requestedSchema: form })
  await until(() => full.codex.reply(0) !== undefined)
  expect(full.codex.reply(0)).toEqual({ id: 0, result: { action: "accept", content: { remember: false }, _meta: null } })
  expect(full.last("permission")).toBeUndefined()
})

test("answers an MCP prompt by picking the option that allows once or for the session, and offers the session only when the server keeps one", async () => {
  const s = setup()
  await started(s)
  const choice = { type: "object", properties: { decision: { type: "string", enum: ["deny", "allow_session", "allow_once"] }, note: { type: "string", default: "ok" } }, required: ["decision"] }
  const ask = (id: number, extra: object) => s.codex.ask(id, "mcpServer/elicitation/request", { threadId: THREAD, turnId: TURN, serverName: "github", mode: "form", _meta: null, message: `Allow call ${id}?`, requestedSchema: choice, ...extra })
  ask(0, {})
  await until(() => s.last("permission")?.detail === "Allow call 0?")
  expect(s.last("permission")?.allowSession).toBe(true)
  s.session.answerPermission(s.last("permission")!.requestId, "allow")
  await until(() => s.codex.reply(0) !== undefined)
  expect(s.codex.reply(0)).toEqual({ id: 0, result: { action: "accept", content: { decision: "allow_once", note: "ok" }, _meta: null } })
  ask(1, {})
  await until(() => s.last("permission")?.detail === "Allow call 1?")
  s.session.answerPermission(s.last("permission")!.requestId, "allow-session")
  await until(() => s.codex.reply(1) !== undefined)
  expect(s.codex.reply(1)).toEqual({ id: 1, result: { action: "accept", content: { decision: "allow_session", note: "ok" }, _meta: { persist: "session" } } })
  ask(2, { requestedSchema: { type: "object", properties: { persist: { type: "boolean" } }, required: ["persist"] } })
  await until(() => s.last("permission")?.detail === "Allow call 2?")
  expect(s.last("permission")?.allowSession).toBe(false)
  s.session.answerPermission(s.last("permission")!.requestId, "allow")
  await until(() => s.codex.reply(2) !== undefined)
  expect(s.codex.reply(2)).toEqual({ id: 2, result: { action: "accept", content: { persist: false }, _meta: null } })
})

test("in full access, asks Codex for MCP prompts and accepts each without a card, and still runs commands without asking", async () => {
  const s = setup({ settings: { ...SETTINGS, permissionMode: "bypassPermissions" } })
  await started(s)
  expect(s.codex.sent("thread/start")[0]).toMatchObject({ approvalPolicy: FULL_ACCESS_APPROVAL, sandbox: "danger-full-access" })
  expect(s.codex.sent("turn/start")[0]).toMatchObject({ approvalPolicy: FULL_ACCESS_APPROVAL, approvalsReviewer: "user", sandboxPolicy: { type: "dangerFullAccess" } })
  const toolCall = { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_name: "ask_access" }
  s.codex.ask(0, "mcpServer/elicitation/request", { threadId: THREAD, turnId: TURN, serverName: "probe", mode: "form", _meta: toolCall, message: "Allow the probe MCP server to run tool \"ask_access\"?", requestedSchema: { type: "object", properties: {} } })
  await until(() => s.codex.reply(0) !== undefined)
  expect(s.codex.reply(0)).toEqual({ id: 0, result: { action: "accept", content: {}, _meta: null } })
  const form = { type: "object", properties: { allow: { type: "boolean", default: true } }, required: ["allow"] }
  s.codex.ask(1, "mcpServer/elicitation/request", { threadId: THREAD, turnId: TURN, serverName: "probe", mode: "form", _meta: null, message: "Allow access?", requestedSchema: form })
  await until(() => s.codex.reply(1) !== undefined)
  expect(s.codex.reply(1)).toEqual({ id: 1, result: { action: "accept", content: { allow: true }, _meta: null } })
  expect(s.last("permission")).toBeUndefined()
})

test("in full access, accepts a command Codex deems dangerous without a card", async () => {
  const s = setup({ settings: { ...SETTINGS, permissionMode: "bypassPermissions" } })
  await started(s)
  s.codex.ask(0, "item/commandExecution/requestApproval", { threadId: THREAD, turnId: TURN, itemId: "exec-rm", command: "/bin/zsh -lc 'rm -rf junk'", cwd: DIR, reason: null })
  await until(() => s.codex.reply(0) !== undefined)
  expect(s.codex.reply(0)).toEqual({ id: 0, result: { decision: "accept" } })
  expect(s.last("permission")).toBeUndefined()
})

test("in full access, still asks before a command that needs network access the network settings do not allow", async () => {
  const s = setup({ settings: { ...SETTINGS, permissionMode: "bypassPermissions" } })
  await started(s)
  const asks = [{ networkApprovalContext: { host: "example.com", protocol: "https" } }, { proposedNetworkPolicyAmendments: [{ host: "example.com", action: "allow" }] }]
  for (const [index, network] of asks.entries()) {
    s.codex.ask(index, "item/commandExecution/requestApproval", { threadId: THREAD, turnId: TURN, itemId: `exec-${index}`, command: "curl https://example.com", reason: null, ...network })
    await until(() => s.last("permission")?.requestId === `exec-${index}`)
    expect(s.codex.reply(index)).toBeUndefined()
    s.session.answerPermission(`exec-${index}`, "decline")
    await until(() => s.codex.reply(index) !== undefined)
  }
})

test("outside full access, asks before a command Codex deems dangerous", async () => {
  const s = setup()
  await started(s)
  s.codex.ask(0, "item/commandExecution/requestApproval", { threadId: THREAD, turnId: TURN, itemId: "exec-rm", command: "/bin/zsh -lc 'rm -rf junk'", reason: null })
  await until(() => s.last("permission")?.requestId === "exec-rm")
  expect(s.codex.reply(0)).toBeUndefined()
})

test("cancels an MCP prompt Comet cannot answer: one that opens a page, and a form with a required field it cannot fill", async () => {
  for (const permissionMode of ["default", "bypassPermissions"] as const) {
    const s = setup({ settings: { ...SETTINGS, permissionMode } })
    await started(s)
    s.codex.ask(0, "mcpServer/elicitation/request", { threadId: THREAD, turnId: TURN, serverName: "github", mode: "url", _meta: null, message: "Sign in", url: "https://example.com", elicitationId: "e1" })
    await until(() => s.codex.reply(0) !== undefined)
    expect(s.codex.reply(0)).toEqual({ id: 0, result: { action: "cancel", content: null, _meta: null } })
  }
  const s = setup({ settings: { ...SETTINGS, permissionMode: "bypassPermissions" } })
  await started(s)
  s.codex.ask(0, "mcpServer/elicitation/request", { threadId: THREAD, turnId: TURN, serverName: "probe", mode: "form", _meta: null, message: "Your name?", requestedSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } })
  await until(() => s.codex.reply(0) !== undefined)
  expect(s.codex.reply(0)).toEqual({ id: 0, result: { action: "cancel", content: null, _meta: null } })
})

test("refuses a request Comet does not handle", async () => {
  const s = setup()
  await started(s)
  s.codex.ask(0, "item/tool/call", { threadId: THREAD, turnId: TURN, callId: "c1", tool: "lookup", arguments: {} })
  await until(() => s.codex.reply(0) !== undefined)
  expect(s.codex.reply(0)).toEqual({ id: 0, error: { code: -32601, message: "Comet does not handle that request." } })
})

test("takes requests from the threads of agents Codex starts", async () => {
  const s = setup()
  await started(s)
  const spawn = { type: "collabAgentToolCall", id: "call_spawn", tool: "spawnAgent", status: "completed", senderThreadId: THREAD, receiverThreadIds: ["child"], prompt: "Read package.json\nReport its scripts.", model: null, reasoningEffort: null, agentsStates: {} }
  s.codex.notify(...item("item/completed", spawn))
  s.codex.notify("item/started", { threadId: "child", turnId: "t2", item: { type: "subAgentActivity", id: "call_x", kind: "started", agentThreadId: "grandchild", agentPath: "/root/a/b" } })
  s.codex.ask(0, "item/commandExecution/requestApproval", { kind: "command", threadId: "grandchild", turnId: "t3", itemId: "exec-g", command: "ls" })
  await until(() => s.last("permission") !== undefined)
  expect(s.last("permission")).toMatchObject({ requestId: "exec-g", detail: "ls" })
  expect(s.last("tool")).toMatchObject({ id: "call_spawn", label: "Started an agent: Read package.json" })
  expect(s.items().some((found) => found.id === "call_x")).toBe(false)

  s.codex.notify("item/agentMessage/delta", { threadId: "child", turnId: "t2", itemId: "m", delta: "Reading" })
  s.codex.notify("item/completed", { threadId: "child", turnId: "t2", item: { type: "subAgentActivity", id: "call_y", kind: "started", agentThreadId: "sibling", agentPath: "/root/a/c" } })
  s.codex.ask(1, "item/commandExecution/requestApproval", { kind: "command", threadId: "sibling", turnId: "t4", itemId: "exec-s", command: "pwd" })
  await until(() => s.last("permission")?.requestId === "exec-s")
  s.codex.notify("serverRequest/resolved", { threadId: "child", requestId: 1 })
  await until(() => s.codex.reply(1) !== undefined)
  expect(s.codex.reply(1)).toEqual({ id: 1, result: { decision: "decline" } })
  expect(s.codex.reply(0)).toBeUndefined()
  expect(s.codex.launches).toBe(1)
})

test("shows each agent Codex starts as a subagent, with what it does, how it ends and what it reports", async () => {
  const s = setup()
  await started(s)
  const subagents = () => {
    const byId = new Map<string, import("@comet/protocol").Subagent>()
    const snapshots: import("@comet/protocol").Subagent[] = []
    for (const event of s.events) {
      if (event.kind === "subagent") {
        byId.set(event.subagent.id, event.subagent)
        snapshots.push(event.subagent)
      } else if (event.kind === "subagent.meta") {
        const prev = byId.get(event.subagent.id)
        const next = { ...event.subagent, items: prev?.items ?? [] }
        byId.set(event.subagent.id, next)
        snapshots.push(next)
      } else if (event.kind === "subagent.items") {
        const prev = byId.get(event.id)
        if (!prev) continue
        const itemsMap = new Map(prev.items.map((i) => [i.id, i]))
        for (const i of event.items) itemsMap.set(i.id, i)
        const next = { ...prev, items: [...itemsMap.values()], ...(event.toolUses !== undefined ? { toolUses: event.toolUses } : {}) }
        byId.set(event.id, next)
        snapshots.push(next)
      }
    }
    return snapshots
  }
  const spawn = { type: "collabAgentToolCall", id: "call_spawn", tool: "spawnAgent", status: "completed", senderThreadId: THREAD, receiverThreadIds: ["child"], prompt: "Find the bugs\nin src.", model: null, reasoningEffort: null, agentsStates: { child: { status: "pendingInit", message: null } } }
  s.codex.notify(...item("item/completed", spawn))
  await until(() => subagents().length > 0)
  expect(subagents()[0]).toEqual({ id: "child", description: "Find the bugs", prompt: "Find the bugs\nin src.", status: "running", background: true, startedAt: expect.any(Number), toolUses: 0, items: [] })
  const child = (method: string, params: object) => s.codex.notify(method, { threadId: "child", ...params })
  child("turn/started", { turn: turn("inProgress", { id: "t-child" }) })
  const command = { type: "commandExecution", id: "exec-c", command: "rg TODO", cwd: DIR, status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null }
  child("item/started", { turnId: "t-child", item: command })
  child("item/completed", { turnId: "t-child", item: { ...command, status: "completed", aggregatedOutput: "3 found", exitCode: 0 } })
  child("item/completed", { turnId: "t-child", item: { type: "agentMessage", id: "m-c", text: "Found 3 bugs.", phase: "final_answer" } })
  s.codex.notify(...item("item/completed", { ...spawn, id: "call_wait", tool: "wait", agentsStates: { child: { status: "completed", message: "Found 3 bugs in src." } } }))
  child("turn/completed", { turn: turn("completed", { id: "t-child" }) })
  await until(() => subagents().at(-1)?.status === "completed")
  expect(subagents().at(-1)).toEqual({
    id: "child",
    description: "Find the bugs",
    prompt: "Find the bugs\nin src.",
    status: "completed",
    background: true,
    startedAt: expect.any(Number),
    endedAt: expect.any(Number),
    summary: "Found 3 bugs in src.",
    toolUses: 1,
    items: [
      { type: "tool", id: "exec-c", name: "Bash", summary: "rg TODO", result: { output: "3 found", isError: false }, kind: "command", label: "Ran rg" },
      { type: "text", id: "m-c", text: "Found 3 bugs.", done: true, at: expect.any(Number) },
    ],
  })
  child("item/started", { turnId: "t-child", item: { type: "subAgentActivity", id: "call_x", kind: "started", agentThreadId: "grandchild", agentPath: "/root/child/say_hello" } })
  await until(() => subagents().some((found) => found.id === "grandchild"))
  const grandchild = () => subagents().findLast((found) => found.id === "grandchild")
  expect(grandchild()).toMatchObject({ description: "say_hello", status: "running" })
  child("item/completed", { turnId: "t-child", item: { type: "subAgentActivity", id: "call_y", kind: "interrupted", agentThreadId: "grandchild", agentPath: "/root/child/say_hello" } })
  await until(() => grandchild()?.status === "stopped")
  expect(s.items().some((found) => found.id === "exec-c" || found.id === "m-c")).toBe(false)
  s.codex.notify(...item("item/completed", { ...spawn, id: "call_more", receiverThreadIds: ["other"], agentsStates: {} }))
  await until(() => subagents().some((found) => found.id === "other"))
  s.codex.hangUp()
  await until(() => subagents().findLast((found) => found.id === "other")?.status === "stopped")
})

test("closing the tab declines open requests and stops the turn", async () => {
  const s = setup()
  await started(s)
  s.codex.ask(0, "item/commandExecution/requestApproval", { kind: "command", threadId: THREAD, turnId: TURN, itemId: "exec-1", command: "ls" })
  s.codex.ask(1, "item/tool/requestUserInput", { threadId: THREAD, turnId: TURN, itemId: "call_1", questions: [{ id: "q", header: "H", question: "Q?", options: null }] })
  await until(() => s.last("question") !== undefined)
  s.session.close()
  await until(() => s.codex.reply(0) !== undefined && s.codex.reply(1) !== undefined && s.codex.sent("turn/interrupt").length > 0)
  expect(s.codex.reply(0)).toEqual({ id: 0, result: { decision: "decline" } })
  expect(s.codex.reply(1)).toEqual({ id: 1, result: { answers: { q: { answers: [] } } } })
  expect(s.last("permission")).toMatchObject({ answered: true })
  expect(s.last("question")).toMatchObject({ answered: true })
})

test("a closed session unsubscribes from its thread, and one that never loaded a thread sends nothing", async () => {
  const s = setup()
  await started(s)
  s.session.close()
  await until(() => s.codex.sent("thread/unsubscribe").length > 0)
  expect(s.codex.sent("thread/unsubscribe")).toEqual([{ threadId: THREAD }])

  s.session.close()
  await Bun.sleep(20)
  expect(s.codex.sent("thread/unsubscribe")).toHaveLength(1)

  const unopened = setup()
  unopened.session.close()
  const unloaded = setup({ resume: THREAD })
  unloaded.session.close()
  await Bun.sleep(20)
  expect(unopened.codex.sent("thread/unsubscribe")).toEqual([])
  expect(unloaded.codex.sent("thread/unsubscribe")).toEqual([])
  expect(unloaded.codex.launches).toBe(0)
})

test("a closed session lets go of each agent thread Codex started once it and the agents it started are idle", async () => {
  const s = setup()
  const active = new Set(["grandchild"])
  const terminals = new Map([["busy", ["p1"]]])
  s.codex.answer("thread/read", ({ threadId }: { threadId: string }) => ({ thread: { id: threadId, status: active.has(threadId) ? { type: "active", activeFlags: [] } : { type: "idle" } } }))
  s.codex.answer("thread/backgroundTerminals/list", ({ threadId }: { threadId: string }) => ({ data: (terminals.get(threadId) ?? []).map((processId) => ({ processId })), nextCursor: null }))
  await started(s)
  const spawn = { type: "collabAgentToolCall", id: "call_spawn", tool: "spawnAgent", status: "completed", senderThreadId: THREAD, receiverThreadIds: ["idle", "busy", "child"], prompt: "Look around.", model: null, reasoningEffort: null, agentsStates: {} }
  s.codex.notify(...item("item/completed", spawn))
  s.codex.notify("item/started", { threadId: "child", turnId: "t2", item: { type: "subAgentActivity", id: "call_x", kind: "started", agentThreadId: "grandchild", agentPath: "/root/a/b" } })
  await until(() => s.items().some((found) => found.id === "call_spawn"))
  const unsubscribed = () => s.codex.sent("thread/unsubscribe").map((params) => params.threadId)
  s.session.close()
  await until(() => unsubscribed().length === 2)
  await Bun.sleep(20)
  expect(unsubscribed()).toEqual([THREAD, "idle"])

  terminals.delete("busy")
  const command = { type: "commandExecution", id: "exec-b", command: "npm run dev", status: "completed", aggregatedOutput: "", exitCode: 0, processId: "p1" }
  s.codex.notify("item/completed", { threadId: "busy", turnId: "t3", item: command })
  await until(() => unsubscribed().length === 3)
  expect(unsubscribed()[2]).toBe("busy")

  active.delete("grandchild")
  s.codex.notify("turn/completed", { threadId: "grandchild", turn: { ...turn("completed"), id: "t4" } })
  await until(() => unsubscribed().length === 5)
  expect(unsubscribed().slice(3)).toEqual(["grandchild", "child"])
  await Bun.sleep(20)
  expect(unsubscribed()).toHaveLength(5)
})

test("an idle session unsubscribes after idleMs and resumes cleanly on the next message", async () => {
  const codex = fakeAppServer()
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("thread/start", { thread: { id: THREAD }, model: "gpt-6.1-sol" })
  codex.answer("thread/resume", { thread: { id: THREAD }, model: "gpt-6.1-sol" })
  codex.answer("turn/start", { turn: turn("inProgress", { startedAt: null }) })
  codex.answer("thread/unsubscribe", { status: "unsubscribed" })
  codex.answer("config/read", { config: {}, layers: null })
  const server = new AppServer(codex.launch)
  const session = new CodexSession(DIR, () => {}, { settings: SETTINGS, onSessionId: () => {} }, server, new ModelCatalog(server), undefined, 40)
  session.send("First")
  await until(() => codex.sent("turn/start").length === 1)
  codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => codex.sent("thread/unsubscribe").length === 1, 1_000)
  codex.notify("thread/closed", { threadId: THREAD })
  session.send("Second")
  await until(() => codex.sent("thread/resume").length === 1 && codex.sent("turn/start").length === 2, 1_000)
  session.close()
})

test("idle-closing a session lets the AppServer close immediately instead of resetting its idle clock", async () => {
  const codex = fakeAppServer()
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("thread/start", { thread: { id: THREAD }, model: "gpt-6.1-sol" })
  codex.answer("turn/start", { turn: turn("inProgress", { startedAt: null }) })
  codex.answer("thread/unsubscribe", { status: "unsubscribed" })
  codex.answer("config/read", { config: {}, layers: null })
  codex.answer("thread/loaded/list", { data: [], nextCursor: null })
  const server = new AppServer(codex.launch, "0.0.0", 5_000)
  const session = new CodexSession(DIR, () => {}, { settings: SETTINGS, onSessionId: () => {} }, server, new ModelCatalog(server), undefined, 40)
  session.send("First")
  await until(() => codex.sent("turn/start").length === 1)
  codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => codex.sent("thread/unsubscribe").length === 1, 1_000)
  codex.notify("thread/closed", { threadId: THREAD })
  await until(() => codex.running === 0, 1_000)
  expect(codex.running).toBe(0)
  session.close()
})

test("arms idle timer when settleExited clears a command that was never in background", async () => {
  const codex = fakeAppServer()
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("thread/start", { thread: { id: THREAD }, model: "gpt-6.1-sol" })
  codex.answer("turn/start", { turn: turn("inProgress", { startedAt: null }) })
  codex.answer("thread/backgroundTerminals/list", { data: [], nextCursor: null })
  codex.answer("thread/unsubscribe", { status: "unsubscribed" })
  codex.answer("config/read", { config: {}, layers: null })
  const server = new AppServer(codex.launch)
  const session = new CodexSession(DIR, () => {}, { settings: SETTINGS, onSessionId: () => {} }, server, new ModelCatalog(server), undefined, 40)
  session.send("Run command")
  await until(() => codex.sent("turn/start").length === 1)
  codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  codex.notify(...item("item/started", { type: "commandExecution", id: "cmd-1", command: "ls", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, processId: "p1" }))
  codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => codex.sent("thread/unsubscribe").length === 1, 1_000)
  session.close()
})

test("closing a session stops active child turns, terminates open terminals, releases failing children, and forces stuck children free after idleMs", async () => {
  const codex = fakeAppServer()
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("thread/start", { thread: { id: THREAD }, model: "gpt-6.1-sol" })
  codex.answer("turn/start", { turn: turn("inProgress", { startedAt: null }) })
  codex.answer("turn/interrupt", {})
  codex.answer("thread/backgroundTerminals/terminate", { terminated: true })
  codex.answer("thread/unsubscribe", { status: "unsubscribed" })
  codex.answer("config/read", { config: {}, layers: null })
  codex.answer("thread/read", ({ threadId }: { threadId: string }) => {
    if (threadId === "failing") throw new Error("gone")
    return { thread: { id: threadId, status: { type: "active", activeFlags: [] } } }
  })
  const server = new AppServer(codex.launch)
  const events: ThreadEvent[] = []
  const session = new CodexSession(DIR, (event) => void events.push(event), { settings: SETTINGS, onSessionId: () => {} }, server, new ModelCatalog(server), undefined, 40)
  session.send("Go")
  await until(() => codex.sent("turn/start").length === 1)
  codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  codex.notify(...item("item/started", { type: "commandExecution", id: "cmd-p", command: "sleep 60", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, processId: "p-parent" }))
  codex.notify(...item("item/completed", { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "completed", senderThreadId: THREAD, receiverThreadIds: ["failing", "stuck"], prompt: "Work", model: null, reasoningEffort: null, agentsStates: {} }))
  codex.notify("turn/started", { threadId: "stuck", turn: turn("inProgress", { id: "stuck-turn" }) })
  codex.notify("item/started", { threadId: "stuck", turnId: "stuck-turn", item: { type: "commandExecution", id: "cmd-c", command: "sleep 60", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, processId: "p-child" } })
  await until(() => events.some((event) => event.kind === "item" && event.item.id === "spawn"))
  await Bun.sleep(20)
  session.close()
  await until(() => codex.sent("turn/interrupt").length === 2, 1_000)
  expect(codex.sent("turn/interrupt")).toEqual([
    { threadId: THREAD, turnId: TURN },
    { threadId: "stuck", turnId: "stuck-turn" },
  ])
  expect(codex.sent("thread/backgroundTerminals/terminate")).toEqual([
    { threadId: THREAD, processId: "p-parent" },
    { threadId: "stuck", processId: "p-child" },
  ])
  await until(() => codex.sent("thread/unsubscribe").map((p) => p.threadId).includes("failing"), 1_000)
  await until(() => codex.sent("thread/unsubscribe").map((p) => p.threadId).includes("stuck"), 1_000)
})

test("closing a session while rewind loads its thread unsubscribes it", async () => {
  const s = setup({ resume: THREAD })
  s.codex.answer("thread/turns/list", {
    data: [
      { id: "t2", items: [{ type: "userMessage", id: "u2", clientId: "m1", content: [] }] },
      { id: "t1", items: [{ type: "userMessage", id: "u1", clientId: "m0", content: [] }] },
    ],
    nextCursor: null,
  })
  s.codex.answer("thread/revert", {})
  const resume = held()
  s.codex.answer("thread/resume", resume.answer)
  const rewinding = s.session.rewind("m1").catch(() => undefined)
  await until(() => s.codex.sent("thread/resume").length === 1)
  s.session.close()
  resume.give({ thread: { id: THREAD }, model: "gpt-6.1-sol" })
  await rewinding
  await until(() => s.codex.sent("thread/unsubscribe").length === 1, 1_000)
  expect(s.codex.sent("thread/unsubscribe")).toEqual([{ threadId: THREAD }])
})

function held() {
  const { promise, resolve } = Promise.withResolvers<unknown>()
  return { answer: () => promise, give: resolve }
}

test("a tab closed while its thread starts runs no turn, and lets the thread go once it has loaded", async () => {
  const s = setup()
  const thread = held()
  s.codex.answer("thread/start", thread.answer)
  s.session.send("Hello")
  await until(() => s.codex.sent("thread/start").length > 0)
  s.session.close()
  const shown = s.events.length
  thread.give({ thread: { id: THREAD }, model: "gpt-6.1-sol" })
  await until(() => s.codex.sent("thread/unsubscribe").length > 0)
  await Bun.sleep(20)
  expect(s.codex.sent("thread/unsubscribe")).toEqual([{ threadId: THREAD }])
  expect(s.codex.sent("turn/start")).toEqual([])
  expect(s.sessionIds).toEqual([])
  s.codex.notify("item/agentMessage/delta", { threadId: THREAD, turnId: TURN, itemId: "m", delta: "late" })
  await Bun.sleep(20)
  expect(s.events.length).toBe(shown)
})

test.each(["model/list", "config/read"])("a tab closed while Codex answers %s runs no turn, and asks Codex to stop none, even after a Stop", async (method) => {
  const s = setup()
  const asked = held()
  s.codex.answer(method, asked.answer)
  s.session.send("Hello")
  await until(() => s.codex.sent(method).length > 0)
  await Bun.sleep(20)
  const stopping = s.session.interrupt()
  s.session.close()
  asked.give(method === "model/list" ? { data: MODELS, nextCursor: null } : { config: {}, layers: null })
  await stopping
  await Bun.sleep(20)
  expect(s.codex.sent("turn/start")).toEqual([])
  expect(s.codex.sent("turn/interrupt")).toEqual([])
  expect(s.codex.sent("thread/start")).toEqual([])
  expect(s.codex.sent("thread/unsubscribe")).toEqual([])
})

test("a tab closed while its turn starts stops the turn once Codex names it, and again once it runs", async () => {
  const s = setup()
  const start = held()
  s.codex.answer("turn/start", start.answer)
  s.session.send("Hello")
  await until(() => s.codex.sent("turn/start").length > 0)
  s.session.steer("Also this")
  s.session.close()
  const shown = s.events.length
  start.give({ turn: turn("inProgress", { startedAt: null }) })
  await until(() => s.codex.sent("turn/interrupt").length > 0)
  expect(s.codex.sent("turn/interrupt")).toEqual([{ threadId: THREAD, turnId: TURN }])

  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  await until(() => s.codex.sent("thread/unsubscribe").length > 0)
  expect(s.codex.sent("turn/interrupt")).toHaveLength(2)
  await Bun.sleep(20)
  expect(s.codex.sent("turn/steer")).toEqual([])
  expect(s.events.length).toBe(shown)
})

test("a Force stop while the turn starts stops it once Codex names it", async () => {
  const s = setup()
  const start = held()
  s.codex.answer("turn/start", start.answer)
  s.session.send("Hello")
  await until(() => s.codex.sent("turn/start").length > 0)
  void s.session.interrupt()
  expect(s.session.forceStop()).toBe(true)
  s.session.close()
  start.give({ turn: turn("inProgress", { startedAt: null }) })
  await until(() => s.codex.sent("turn/interrupt").length > 0)
  expect(s.codex.sent("turn/interrupt")).toEqual([{ threadId: THREAD, turnId: TURN }])
})

test("a closed tab whose turn fails to start shows nothing", async () => {
  const s = setup()
  const start = held()
  s.codex.answer("turn/start", () => start.answer().then(() => Promise.reject(new Error("Model not available"))))
  s.session.send("Hello")
  await until(() => s.codex.sent("turn/start").length > 0)
  s.session.close()
  const shown = s.events.length
  start.give(undefined)
  await until(() => s.codex.sent("thread/unsubscribe").length > 0)
  expect(s.events.length).toBe(shown)
})

test("a turn's end closes the requests it left open", async () => {
  const s = setup()
  await started(s)
  s.codex.ask(0, "item/commandExecution/requestApproval", { kind: "command", threadId: THREAD, turnId: TURN, itemId: "exec-1", command: "ls" })
  await until(() => s.last("permission") !== undefined)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted") })
  await until(() => !s.session.busy)
  expect(s.last("permission")).toMatchObject({ answered: true })
})

test("warns once that an MCP server did not start, until it starts", async () => {
  const s = setup()
  await started(s)
  const status = (name: string, status: string, error: string | null = null) => s.codex.notify("mcpServer/startupStatus/updated", { threadId: THREAD, name, status, error, failureReason: null })
  const failure = "MCP client for `docs` failed to start: MCP startup failed: No such file or directory (os error 2)"
  status("docs", "starting")
  status("docs", "failed", failure)
  status("docs", "starting")
  status("docs", "failed", failure)
  status("search", "failed")
  status("docs", "ready")
  status("docs", "failed", failure)
  status("github", "ready")
  await until(() => s.items().filter((item) => item.type === "notice").length === 3)
  await Bun.sleep(20)
  const notices = s.items().filter((item) => item.type === "notice")
  expect(notices).toEqual([
    { type: "notice", id: expect.stringMatching(/^mcp-failed:/), text: `MCP server docs did not start.\n${failure}`, warning: true },
    { type: "notice", id: expect.stringMatching(/^mcp-failed:/), text: "MCP server search did not start.", warning: true },
    { type: "notice", id: expect.stringMatching(/^mcp-failed:/), text: `MCP server docs did not start.\n${failure}`, warning: true },
  ])
  expect(new Set(notices.map((notice) => notice.id)).size).toBe(3)
})

test("shows a failed turn's error before its result", async () => {
  const s = setup()
  await started(s)
  s.codex.notify("error", { threadId: THREAD, turnId: TURN, willRetry: true, error: { message: "Reconnecting... 2/5" } })
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("failed", { error: { message: "You've hit your usage limit." }, durationMs: 10 }) })
  await until(() => !s.session.busy)
  expect(s.events).toContainEqual({ kind: "retry", attempt: 2, maxRetries: 5, delayMs: 0, error: "Reconnecting... 2/5" })
  expect(s.items().slice(-2)).toEqual([
    { type: "error", id: `error:${TURN}`, message: "You've hit your usage limit." },
    { type: "result", id: expect.stringMatching(/^result:/), durationMs: 10, isError: true },
  ])
})

test("counts on from the last retry when Codex's retry gives no limit", async () => {
  const s = setup()
  await started(s)
  const error = (message: string, willRetry = true) => s.codex.notify("error", { threadId: THREAD, turnId: TURN, willRetry, error: { message } })
  error("Reconnecting... 3/5")
  error("Waiting for the network")
  error("Waiting for the network")
  error("The stream ended", false)
  await until(() => s.events.filter((event) => event.kind === "retry").length === 3)
  await Bun.sleep(20)
  expect(s.events.filter((event) => event.kind === "retry")).toEqual([
    { kind: "retry", attempt: 3, maxRetries: 5, delayMs: 0, error: "Reconnecting... 3/5" },
    { kind: "retry", attempt: 4, delayMs: 0, error: "Waiting for the network" },
    { kind: "retry", attempt: 5, delayMs: 0, error: "Waiting for the network" },
  ])
})

async function retriedReply(s: ReturnType<typeof setup>) {
  await started(s)
  s.codex.notify(...item("item/started", { type: "agentMessage", id: "draft", text: "", phase: "final_answer" }))
  s.codex.notify("item/agentMessage/delta", { threadId: THREAD, turnId: TURN, itemId: "draft", delta: "The fi" })
  s.codex.notify("error", { threadId: THREAD, turnId: TURN, willRetry: true, error: { message: "Reconnecting... 1/5" } })
  s.codex.notify(...item("item/started", { type: "agentMessage", id: "reply", text: "", phase: "final_answer" }))
  s.codex.notify(...item("item/completed", { type: "agentMessage", id: "reply", text: "The fix is in.", phase: "final_answer" }))
}

test("removes a reply that Codex abandoned on a retry and streamed again", async () => {
  const s = setup()
  await retriedReply(s)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { durationMs: 10 }) })
  await until(() => !s.session.busy)
  expect(s.events).toContainEqual({ kind: "items.remove", ids: ["draft"] })
  expect(s.events.findIndex((event) => event.kind === "items.remove")).toBeLessThan(s.events.findIndex((event) => event.kind === "item" && event.item.type === "result"))
})

test("keeps an abandoned reply that the turn lists, or that a stop ended", async () => {
  const listed = setup()
  await retriedReply(listed)
  listed.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { items: [{ type: "agentMessage", id: "draft", text: "The fi", phase: "final_answer" }] }) })
  const stopped = setup()
  await retriedReply(stopped)
  stopped.codex.notify(...recorded(stopped.items()[0]!.id))
  stopped.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted") })
  await until(() => !listed.session.busy && !stopped.session.busy)
  expect(listed.events.some((event) => event.kind === "items.remove")).toBe(false)
  expect(stopped.events.some((event) => event.kind === "items.remove")).toBe(false)
})

test("keeps a reply streaming at a retry when no later reply replaces it", async () => {
  const s = setup()
  await started(s)
  s.codex.notify(...item("item/started", { type: "agentMessage", id: "draft", text: "", phase: "final_answer" }))
  s.codex.notify("error", { threadId: THREAD, turnId: TURN, willRetry: true, error: { message: "Reconnecting... 1/5" } })
  s.codex.notify(...item("item/completed", { type: "agentMessage", id: "draft", text: "The fix is in.", phase: "final_answer" }))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  expect(s.events.some((event) => event.kind === "items.remove")).toBe(false)
})

const MINUTE = 60_000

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

test("fails a turn that Codex has not resumed 10 minutes after a retry, and asks Codex to stop it", async () => {
  const s = setup()
  await started(s)
  await fakeTime(async () => {
    s.codex.notify("error", { threadId: THREAD, turnId: TURN, willRetry: true, error: { message: "Reconnecting... waiting for network" } })
    await flush()
    jest.advanceTimersByTime(10 * MINUTE - 1)
    expect(s.session.busy).toBe(true)
    jest.advanceTimersByTime(1)
  })
  expect(s.session.busy).toBe(false)
  expect(s.last("error")?.message).toBe("Codex did not recover from a failed request in 10 minutes, so the turn was stopped. Codex said: Reconnecting... waiting for network")
  await until(() => s.codex.sent("turn/interrupt").length > 0)
  expect(s.codex.sent("turn/interrupt")).toEqual([{ threadId: THREAD, turnId: TURN }])
})

test("a later retry does not move the 10 minutes, and the turn fails with Codex's last error", async () => {
  const s = setup()
  await started(s)
  const retry = (attempt: number) => s.codex.notify("error", { threadId: THREAD, turnId: TURN, willRetry: true, error: { message: `Reconnecting... ${attempt}/5` } })
  await fakeTime(async () => {
    retry(1)
    await flush()
    jest.advanceTimersByTime(9 * MINUTE)
    retry(2)
    await flush()
    jest.advanceTimersByTime(MINUTE - 1)
    expect(s.session.busy).toBe(true)
    jest.advanceTimersByTime(1)
  })
  expect(s.session.busy).toBe(false)
  expect(s.last("error")?.message).toBe("Codex did not recover from a failed request in 10 minutes, so the turn was stopped. Codex said: Reconnecting... 2/5")
})

test("what Codex reports while it retries, other than the model's output, does not end the retry streak", async () => {
  const s = setup()
  await started(s)
  await fakeTime(async () => {
    s.codex.notify("error", { threadId: THREAD, turnId: TURN, willRetry: true, error: { message: "Reconnecting... 1/5" } })
    await flush()
    jest.advanceTimersByTime(5 * MINUTE)
    s.codex.notify("thread/tokenUsage/updated", { threadId: THREAD, turnId: TURN, tokenUsage: { last: { totalTokens: 9 }, modelContextWindow: null } })
    s.codex.notify("mcpServer/startupStatus/updated", { threadId: THREAD, name: "docs", status: "ready", error: null })
    s.codex.notify("hook/completed", { threadId: THREAD, turnId: TURN, run: { eventName: "Stop", status: "completed", entries: [] } })
    await flush()
    jest.advanceTimersByTime(5 * MINUTE)
  })
  expect(s.session.busy).toBe(false)
})

test("the model's output ends a retry streak, and the next retry starts a new 10 minutes", async () => {
  const s = setup()
  await started(s)
  const retry = () => s.codex.notify("error", { threadId: THREAD, turnId: TURN, willRetry: true, error: { message: "Reconnecting... 1/5" } })
  await fakeTime(async () => {
    retry()
    await flush()
    jest.advanceTimersByTime(9 * MINUTE)
    s.codex.notify("item/agentMessage/delta", { threadId: THREAD, turnId: TURN, itemId: "m1", delta: "Back" })
    await flush()
    jest.advanceTimersByTime(60 * MINUTE)
    expect(s.session.busy).toBe(true)
    retry()
    await flush()
    jest.advanceTimersByTime(10 * MINUTE - 1)
    expect(s.session.busy).toBe(true)
    jest.advanceTimersByTime(1)
  })
  expect(s.session.busy).toBe(false)
})

test("leaves a stalled retry to a stop the user asked for", async () => {
  const s = setup()
  await started(s)
  s.codex.answer("turn/interrupt", () => new Promise(() => {}))
  await fakeTime(async () => {
    s.codex.notify("error", { threadId: THREAD, turnId: TURN, willRetry: true, error: { message: "Reconnecting... 1/5" } })
    await flush()
    void s.session.interrupt()
    await flush()
    jest.advanceTimersByTime(10 * MINUTE)
  })
  expect(s.session.busy).toBe(true)
  expect(s.items().some((found) => found.type === "error")).toBe(false)
})

test("fails the turn when the app-server dies, and loads the thread into a new one on the next message", async () => {
  const s = setup()
  await started(s)
  s.codex.hangUp()
  await until(() => !s.session.busy)
  expect(s.last("error")).toMatchObject({ message: "The agent's process ended." })
  expect(s.events.at(-1)).toEqual({ kind: "status", busy: false })
  s.session.send("Try again")
  await until(() => s.codex.sent("turn/start").length === 2)
  expect(s.codex.launches).toBe(2)
  expect(s.codex.sent("thread/resume")).toEqual([expect.objectContaining({ threadId: THREAD })])
})

test("fails the turn when Codex refuses it", async () => {
  const s = setup()
  s.codex.answer("turn/start", () => {
    throw new Error("Model not available")
  })
  s.session.send("Hi")
  await until(() => !s.session.busy)
  expect(s.last("error")).toMatchObject({ message: "Model not available" })
})

test("asks for the reasoning summary Codex's config sets for the project, else auto", async () => {
  const configured = setup()
  configured.codex.answer("config/read", { config: { model_reasoning_summary: "concise" }, layers: null })
  configured.session.send("Hi")
  await until(() => configured.codex.sent("turn/start").length > 0)
  expect(configured.codex.sent("config/read")).toEqual([{ cwd: DIR, includeLayers: false }])
  expect(configured.codex.sent("turn/start")[0]).toMatchObject({ summary: "concise" })

  const unread = setup()
  unread.codex.answer("config/read", () => {
    throw new Error("Invalid config")
  })
  unread.session.send("Hi")
  await until(() => unread.codex.sent("turn/start").length > 0)
  expect(unread.codex.sent("turn/start")[0]).toMatchObject({ summary: "auto" })
})

test("runs Default on the model, effort and speed in Codex's config, read once per turn", async () => {
  const s = setup()
  s.codex.answer("config/read", { config: { model: "gpt-6-luna", model_reasoning_effort: "low", service_tier: "fast" }, layers: null })
  await started(s)
  expect(s.codex.sent("config/read")).toHaveLength(1)
  expect(s.codex.sent("thread/start")[0]).toMatchObject({ model: "gpt-6-luna" })
  expect(s.codex.sent("turn/start")[0]).toMatchObject({ model: "gpt-6-luna", effort: "low", serviceTier: "priority" })
})

test("each turn of an open thread runs at the picked speed, and at the one in Codex's config when none is picked", async () => {
  for (const [service_tier, unpicked] of [["fast", "priority"], [undefined, null]] as const) {
    const s = setup()
    s.codex.answer("config/read", { config: { service_tier }, layers: null })
    for (const fast of [undefined, false, true, undefined]) {
      await s.session.configure({ ...SETTINGS, ...(fast === undefined ? {} : { fast }) })
      s.session.send("Hello")
      const turns = s.codex.sent("turn/start").length
      await until(() => s.codex.sent("turn/start").length > turns)
      s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
      s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
      await until(() => !s.session.busy)
    }
    expect(s.codex.sent("turn/start").map((sent) => sent.serviceTier)).toEqual([unpicked, null, "priority", unpicked])
  }
})

const hookRun = (eventName: string, status: string, entries: readonly { kind: string; text: string }[]) => ({ threadId: THREAD, turnId: TURN, run: { eventName, status, entries } })

test("shows why a hook stopped a turn that had no answer as an error", async () => {
  const s = setup()
  await started(s)
  s.codex.notify("hook/completed", hookRun("userPromptSubmit", "completed", [{ kind: "context", text: "Read the docs." }]))
  s.codex.notify("hook/completed", { ...hookRun("userPromptSubmit", "stopped", [{ kind: "stop", text: "Prompts on main are blocked." }]), turnId: "another-turn" })
  s.codex.notify("hook/completed", hookRun("userPromptSubmit", "stopped", [{ kind: "feedback", text: "Ignored." }, { kind: "stop", text: " Prompts on main are blocked. " }]))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  const ended = s.items().slice(-2)
  expect(ended[0]).toEqual({ type: "error", id: `hook-stop:${TURN}`, message: "The userPromptSubmit hook stopped the turn.\nPrompts on main are blocked." })
  expect(ended[1]).toMatchObject({ type: "result", isError: false })
})

test("shows why a hook stopped a turn that answered as a warning, so the answer stands", async () => {
  const s = setup()
  await started(s)
  s.codex.notify(...item("item/completed", { type: "agentMessage", id: "msg_1", text: "Hi!", phase: "final_answer" }))
  s.codex.notify("hook/completed", hookRun("stop", "stopped", [{ kind: "stop", text: "Stop here." }]))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  expect(s.items().some((found) => found.type === "error")).toBe(false)
  expect(s.last("notice")).toEqual({ type: "notice", id: `hook-stop:${TURN}`, text: "The stop hook stopped the turn.\nStop here.", warning: true, stopsTurn: true })
})

test("a hook that stops a turn after only commentary shows as an error", async () => {
  const s = setup()
  await started(s)
  s.codex.notify(...item("item/completed", { type: "agentMessage", id: "msg_1", text: "Running tests.", phase: "commentary" }))
  s.codex.notify("hook/completed", hookRun("preToolUse", "stopped", [{ kind: "stop", text: "No tests on Fridays." }]))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  expect(s.last("error")).toEqual({ type: "error", id: `hook-stop:${TURN}`, message: "The preToolUse hook stopped the turn.\nNo tests on Fridays." })
})

test("shows each hook run's warnings as a notice, and the turn goes on", async () => {
  const s = setup()
  await started(s)
  s.codex.notify("hook/completed", hookRun("preToolUse", "completed", [{ kind: "warning", text: " Tests are slow. " }, { kind: "context", text: "Read the docs." }, { kind: "warning", text: "Lint is off." }]))
  s.codex.notify("hook/completed", hookRun("preToolUse", "completed", [{ kind: "warning", text: "Tests are slow." }]))
  s.codex.notify("hook/completed", hookRun("postToolUse", "completed", [{ kind: "warning", text: " " }]))
  s.codex.notify("hook/completed", { ...hookRun("preToolUse", "completed", [{ kind: "warning", text: "Not this turn." }]), turnId: "another-turn" })
  s.codex.notify(...item("item/completed", { type: "agentMessage", id: "msg_1", text: "Done.", phase: "final_answer" }))
  await until(() => s.last("text") !== undefined)
  const notices = s.items().filter((found) => found.type === "notice")
  expect(notices).toEqual([
    { type: "notice", id: expect.stringMatching(/^hook-warning:/), text: "The preToolUse hook warned.\nTests are slow.\nLint is off.", warning: true },
    { type: "notice", id: expect.stringMatching(/^hook-warning:/), text: "The preToolUse hook warned.\nTests are slow.", warning: true },
  ])
  expect(notices[0]!.id).not.toBe(notices[1]!.id)
  expect(s.session.busy).toBe(true)
})

test("a hook that warns and stops the turn shows both", async () => {
  const s = setup()
  await started(s)
  s.codex.notify("hook/completed", hookRun("userPromptSubmit", "stopped", [{ kind: "warning", text: "Main is protected." }, { kind: "stop", text: "Prompts on main are blocked." }]))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  expect(s.last("notice")).toMatchObject({ text: "The userPromptSubmit hook warned.\nMain is protected.", warning: true })
  expect(s.last("error")).toEqual({ type: "error", id: `hook-stop:${TURN}`, message: "The userPromptSubmit hook stopped the turn.\nPrompts on main are blocked." })
})

const recorded = (id: string) => item("item/started", { type: "userMessage", id: `codex-${id}`, clientId: id, content: [] })

async function recording() {
  const unsent: string[][] = []
  const s = setup({ onUnsent: (messages) => void unsent.push(messages.map((message) => message.text)) })
  await started(s)
  s.codex.notify(...recorded(s.items()[0]!.id))
  const steer = async (text: string) => {
    const count = s.codex.sent("turn/steer").length
    s.session.steer(text)
    await until(() => s.codex.sent("turn/steer").length > count)
    await Bun.sleep(5)
    return s.items().findLast((found) => found.type === "user")!.id
  }
  const stop = async () => {
    void s.session.interrupt()
    await until(() => s.codex.sent("turn/interrupt").length === 1)
  }
  const ended = () => s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted") })
  return { ...s, unsent, steer, stop, ended }
}

test("a message Codex took and dropped as the turn stopped goes back to the queue, and one it recorded does not", async () => {
  const s = await recording()
  s.codex.notify(...recorded(await s.steer("Kept")))
  const dropped = await s.steer("Dropped")
  await s.stop()
  s.ended()
  await until(() => !s.session.busy)
  expect(s.unsent).toEqual([["Dropped"]])
  expect(s.events).toContainEqual({ kind: "items.remove", ids: [dropped] })
  expect(s.codex.sent("turn/start")).toHaveLength(1)
})

test("a dropped message goes out before one sent after the stop, in the turn that follows", async () => {
  const s = await recording()
  await s.steer("First")
  await s.stop()
  s.session.steer("Second")
  s.ended()
  await until(() => s.codex.sent("turn/start").length === 2)
  expect(s.codex.sent("turn/start")[1].input).toMatchObject([{ text: "First" }])
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "turn-2" }) })
  await until(() => s.codex.sent("turn/steer").length === 2)
  expect(s.codex.sent("turn/steer")[1].input).toMatchObject([{ text: "Second" }])
  expect(s.unsent).toEqual([])
})

test("a Codex that reports no message ids drops none of the messages it took", async () => {
  const unsent: unknown[] = []
  const s = setup({ onUnsent: (messages) => void unsent.push(...messages) })
  await started(s)
  s.codex.notify(...item("item/started", { type: "userMessage", id: "u1", clientId: null, content: [] }))
  s.session.steer("Use bun")
  await until(() => s.codex.sent("turn/steer").length === 1)
  await Bun.sleep(5)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted") })
  await until(() => !s.session.busy)
  expect(unsent).toEqual([])
})

test("a first message that a Stop ended the turn before Codex recorded goes back to the queue", async () => {
  const unsent: string[][] = []
  const s = setup({ onUnsent: (messages) => void unsent.push(messages.map((message) => message.text)) })
  await started(s)
  const message = s.items()[0]!.id
  void s.session.interrupt()
  await until(() => s.codex.sent("turn/interrupt").length === 1)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted") })
  await until(() => !s.session.busy)
  expect(unsent).toEqual([["Hello"]])
  expect(s.events).toContainEqual({ kind: "items.remove", ids: [message] })
  expect(s.codex.sent("turn/start")).toHaveLength(1)
})

test("a first message a Stop dropped goes out before one sent after the stop, in the turn that follows", async () => {
  const s = setup()
  await started(s)
  void s.session.interrupt()
  await until(() => s.codex.sent("turn/interrupt").length === 1)
  s.session.steer("Second")
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted") })
  await until(() => s.codex.sent("turn/start").length === 2)
  expect(s.codex.sent("turn/start")[1].input).toMatchObject([{ text: "Hello" }])
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "turn-2" }) })
  await until(() => s.codex.sent("turn/steer").length === 1)
  expect(s.codex.sent("turn/steer")[0].input).toMatchObject([{ text: "Second" }])
})

test("a stopped turn keeps a first message that Codex lists in the ended turn, or recorded with no id", async () => {
  for (const clientId of ["listed", null]) {
    const unsent: unknown[] = []
    const s = setup({ onUnsent: (messages) => void unsent.push(...messages) })
    await started(s)
    const message = { type: "userMessage", id: "u1", clientId: clientId && s.items()[0]!.id, content: [] }
    if (!clientId) s.codex.notify(...item("item/started", message))
    s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted", clientId ? { items: [message] } : {}) })
    await until(() => !s.session.busy)
    expect(unsent).toEqual([])
    expect(s.events.some((event) => event.kind === "items.remove")).toBe(false)
  }
})

test("a message Codex took is handed back when its turn fails before it was recorded", async () => {
  const s = await recording()
  await s.steer("Dropped")
  s.codex.hangUp()
  await until(() => !s.session.busy)
  expect(s.unsent).toEqual([["Dropped"]])
})

test("closing hands back, once, the messages Codex has not taken: asked, accepted or held by a Stop", async () => {
  const s = await recording()
  s.codex.notify(...recorded(await s.steer("Read")))
  const accepted = await s.steer("Accepted")
  const answer = held()
  s.codex.answer("turn/steer", () => answer.answer())
  const asked = await s.steer("Asked")
  await s.stop()
  s.session.steer("Held", [{ mediaType: "image/png", data: "abc" }])
  const last = s.items().findLast((found) => found.type === "user")!.id
  s.session.close()
  expect(s.unsent).toEqual([["Accepted", "Asked", "Held"]])
  expect(s.events).toContainEqual({ kind: "items.remove", ids: [accepted, asked, last] })
  expect(s.codex.sent("turn/interrupt").length).toBeGreaterThan(0)
  const steers = s.codex.sent("turn/steer").length
  answer.give({ turnId: TURN })
  s.ended()
  await Bun.sleep(20)
  s.session.close()
  expect(s.unsent).toHaveLength(1)
  expect(s.codex.sent("turn/steer")).toHaveLength(steers)
  expect(s.codex.sent("turn/start")).toHaveLength(1)
})

test("closing before the turn has started hands back what waits to join it, and it is never sent", async () => {
  const { s, unsent } = unsentOf()
  s.session.send("Hello")
  await until(() => s.codex.sent("turn/start").length === 1)
  s.session.steer("Also this")
  s.session.close()
  expect(unsent).toMatchObject([{ text: "Also this" }])
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  await until(() => s.codex.sent("turn/interrupt").length > 0)
  await Bun.sleep(5)
  expect(s.codex.sent("turn/steer")).toEqual([])
})

test("closing hands back a message whose turn ended before Codex answered for it", async () => {
  const { s, unsent } = unsentOf()
  s.codex.answer("turn/steer", () => new Promise(() => {}))
  await started(s)
  s.session.steer("Also this")
  await until(() => s.codex.sent("turn/steer").length === 1)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  s.session.close()
  expect(unsent).toMatchObject([{ text: "Also this" }])
})

test("closing hands back nothing that a Codex with no message ids accepted, as it may have run", async () => {
  const { s, unsent } = unsentOf()
  await started(s)
  s.codex.notify(...item("item/started", { type: "userMessage", id: "u1", clientId: null, content: [] }))
  s.session.steer("Use bun")
  await until(() => s.codex.sent("turn/steer").length === 1)
  await Bun.sleep(5)
  s.session.close()
  expect(unsent).toEqual([])
})

test("a message steered while no turn runs starts a turn of its own", async () => {
  const s = setup()
  s.session.steer("Hello")
  await until(() => s.codex.sent("turn/start").length === 1)
  const message = s.last("user")!
  expect(message).not.toHaveProperty("steered")
  expect(s.codex.sent("turn/start")[0]).toMatchObject({ clientUserMessageId: message.id })
  expect(s.codex.sent("turn/steer")).toEqual([])
})

test("a message steered into a turn that ends before it starts begins the next turn", async () => {
  const s = setup()
  s.session.send("Hello")
  await until(() => s.codex.sent("turn/start").length === 1)
  s.session.steer("Also this")
  const steered = s.last("user")!
  await Bun.sleep(20)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted") })
  await until(() => s.codex.sent("turn/start").length === 2)
  expect(s.codex.sent("turn/start")[1]).toMatchObject({ clientUserMessageId: steered.id })
  expect(s.codex.sent("turn/steer")).toEqual([])
})

test("a turn Codex names as started in its answer takes steered messages without waiting for turn/started", async () => {
  const s = setup()
  s.codex.answer("turn/start", { turn: turn("inProgress") })
  s.session.send("Hello")
  await until(() => s.events.some((event) => event.kind === "init"))
  s.session.steer("Also this")
  await until(() => s.codex.sent("turn/steer").length === 1)
  expect(s.codex.sent("turn/steer")[0]).toMatchObject({ expectedTurnId: TURN, clientUserMessageId: s.last("user")!.id })
})

test("a message steered before the turn starts waits for the next turn when a Stop comes before the start", async () => {
  const { s, unsent } = unsentOf()
  s.session.send("Hello")
  await until(() => s.codex.sent("turn/start").length === 1)
  s.session.steer("Also this")
  const steered = s.last("user")!
  void s.session.interrupt()
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  s.codex.notify(...recorded(s.items()[0]!.id))
  await until(() => s.codex.sent("turn/interrupt").length === 1)
  await until(() => s.last("user")?.waiting === true)
  expect(s.codex.sent("turn/steer")).toEqual([])
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted") })
  await until(() => s.codex.sent("turn/start").length === 2)
  expect(s.codex.sent("turn/start")[1]).toMatchObject({ clientUserMessageId: steered.id })
  expect(unsent).toEqual([])
})

test("a message Codex refuses after its turn ended joins the turn that runs by then", async () => {
  const { s, unsent } = unsentOf()
  const first = held()
  let steers = 0
  s.codex.answer("turn/steer", () => (steers++ === 0 ? first.answer().then(refuse("no active turn to steer")) : { turnId: "turn-2" }))
  await started(s)
  s.session.steer("Also this")
  const steered = s.last("user")!
  await until(() => s.codex.sent("turn/steer").length === 1)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  s.session.send("Next")
  await until(() => s.codex.sent("turn/start").length === 2)
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "turn-2" }) })
  first.give(undefined)
  await until(() => s.codex.sent("turn/steer").length === 2)
  expect(s.codex.sent("turn/steer")[1]).toMatchObject({ expectedTurnId: "turn-2", clientUserMessageId: steered.id })
  expect(unsent).toEqual([])
})

test("a turn that fails to start after a Force stop leaves the next turn running", async () => {
  const s = setup()
  const start = held()
  let starts = 0
  s.codex.answer("turn/start", () => (starts++ === 0 ? start.answer().then(() => Promise.reject(new Error("Model not available"))) : { turn: turn("inProgress", { id: "turn-2", startedAt: null }) }))
  s.session.send("Hello")
  await until(() => s.codex.sent("turn/start").length === 1)
  void s.session.interrupt()
  expect(s.session.forceStop()).toBe(true)
  s.session.send("Again")
  await until(() => s.codex.sent("turn/start").length === 2)
  start.give(undefined)
  await Bun.sleep(20)
  expect(s.session.busy).toBe(true)
  expect(s.last("error")).toBeUndefined()
})

test("a request that arrives after the tab closed is declined", async () => {
  const s = setup()
  const start = held()
  s.codex.answer("turn/start", start.answer)
  s.session.send("Hello")
  await until(() => s.codex.sent("turn/start").length === 1)
  s.session.close()
  s.codex.ask(0, "item/commandExecution/requestApproval", { kind: "command", threadId: THREAD, turnId: TURN, itemId: "exec-1", command: "ls" })
  await until(() => s.codex.reply(0) !== undefined)
  expect(s.codex.reply(0)).toEqual({ id: 0, result: { decision: "decline" } })
})

test("a closed tab whose turn ends before it starts lets the thread go", async () => {
  const s = setup()
  const start = held()
  s.codex.answer("turn/start", start.answer)
  s.session.send("Hello")
  await until(() => s.codex.sent("turn/start").length === 1)
  s.session.close()
  start.give({ turn: turn("inProgress", { startedAt: null }) })
  await until(() => s.codex.sent("turn/interrupt").length === 1)
  expect(s.codex.sent("thread/unsubscribe")).toEqual([])
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted") })
  await until(() => s.codex.sent("thread/unsubscribe").length === 1)
  expect(s.codex.sent("thread/unsubscribe")).toEqual([{ threadId: THREAD }])
})

test("a thread found gone after the tab closed is not dropped from the tab", async () => {
  let lost = 0
  const s = setup({ resume: THREAD, onSessionLost: () => void lost++ })
  const resume = held()
  s.codex.answer("thread/resume", () => resume.answer().then(refuse(`no rollout found for thread id ${THREAD}`, -32600)))
  s.session.send("Hello")
  await until(() => s.codex.sent("thread/resume").length === 1)
  s.session.close()
  resume.give(undefined)
  await Bun.sleep(20)
  expect(lost).toBe(0)
})

test("a thread Codex no longer has shows why, for a session that does not listen for it", async () => {
  const s = setup({ resume: THREAD })
  s.codex.answer("thread/resume", refuse(`no rollout found for thread id ${THREAD}`, -32600))
  s.session.send("Hello")
  await until(() => !s.session.busy)
  expect(s.last("error")).toMatchObject({ message: "Codex could not find the earlier conversation. Your next message starts a new conversation in this tab." })
})

test("what Codex says about a turn after a Force stop ended it changes nothing", async () => {
  const s = setup()
  await started(s)
  void s.session.interrupt()
  expect(s.session.forceStop()).toBe(true)
  const shown = s.items().length
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  s.codex.notify("model/rerouted", { threadId: THREAD, turnId: TURN, fromModel: "gpt-6.1-sol", toModel: "gpt-6-luna", reason: "highRiskCyberActivity" })
  s.codex.notify(...item("item/started", { type: "userMessage", id: "u9", clientId: "late", content: [] }))
  s.codex.notify(...item("item/started", { type: "webSearch", id: "w9", query: "late" }))
  s.codex.notify(...item("item/completed", { type: "webSearch", id: "w9", query: "late" }))
  s.codex.notify(...item("item/completed", { type: "agentMessage", id: "msg_9", text: "Done.", phase: "final_answer" }))
  s.codex.notify("hook/completed", hookRun("stop", "stopped", [{ kind: "stop", text: "Stop here." }]))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted") })
  await until(() => s.items().some((found) => found.id === "msg_9"))
  await Bun.sleep(20)
  expect(s.session.busy).toBe(false)
  expect(s.items().slice(shown).filter((found) => found.type === "result" || found.type === "error")).toEqual([])
  s.session.send("Again")
  await until(() => s.codex.sent("turn/start").length === 2)
  expect(s.codex.launches).toBe(1)
})

test("shows the model Codex moved a turn to before the turn started", async () => {
  const s = setup()
  s.session.send("Hello")
  await until(() => s.codex.sent("turn/start").length === 1)
  s.codex.notify("model/rerouted", { threadId: THREAD, turnId: TURN, fromModel: "gpt-6.1-sol", toModel: "gpt-6-luna", reason: "highRiskCyberActivity" })
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  await until(() => s.events.some((event) => event.kind === "init"))
  await Bun.sleep(20)
  expect(s.events.filter((event) => event.kind === "init")).toEqual([{ kind: "init", model: "GPT-6-Luna" }])
})

test("tells the tab the model once, while each turn runs on the same one", async () => {
  const s = setup()
  await started(s)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  s.session.send("Again")
  await until(() => s.codex.sent("turn/start").length === 2)
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "turn-2" }) })
  await until(() => s.session.busy && s.events.filter((event) => event.kind === "init").length >= 1)
  await Bun.sleep(20)
  expect(s.events.filter((event) => event.kind === "init")).toEqual([{ kind: "init", model: "GPT-6.1-Sol" }])
})

test("the end of another turn leaves the running turn going", async () => {
  const s = setup()
  await started(s)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { id: "another-turn" }) })
  await Bun.sleep(20)
  expect(s.session.busy).toBe(true)
  expect(s.last("result")).toBeUndefined()
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  expect(s.last("result")).toMatchObject({ id: `result:${s.items()[0]!.id}` })
})

test("a turn that Codex ends before it answers turn/start still ends", async () => {
  const s = setup()
  const start = held()
  s.codex.answer("turn/start", start.answer)
  s.session.send("Hello")
  await until(() => s.codex.sent("turn/start").length === 1)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("failed", { error: { message: "No." } }) })
  await until(() => !s.session.busy)
  expect(s.last("result")).toMatchObject({ isError: true })
})

test("a command with no process id settles when every live terminal belongs to another command", async () => {
  const s = setup()
  s.codex.answer("thread/backgroundTerminals/list", { data: [{ processId: "p-live" }], nextCursor: null })
  await started(s)
  s.codex.notify(...item("item/started", runningCommand("live", "p-live")))
  s.codex.notify(...item("item/started", runningCommand("unknown", null)))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => commandResults(s, "unknown").length > 0)
  expect(commandResults(s, "unknown")).toEqual([expect.objectContaining({ result: { output: "The tool call did not finish.", isError: true } })])
  expect(commandResults(s, "live")).toEqual([])
})

test("joins the reasons of every hook that stopped a turn, and a blank answer is no answer", async () => {
  const s = setup()
  await started(s)
  s.codex.notify(...item("item/completed", { type: "agentMessage", id: "msg_1", text: "  ", phase: "final_answer" }))
  s.codex.notify("hook/completed", hookRun("preToolUse", "stopped", []))
  s.codex.notify("hook/completed", hookRun("stop", "stopped", [{ kind: "stop", text: "Enough." }]))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  expect(s.last("error")).toEqual({ type: "error", id: `hook-stop:${TURN}`, message: "The preToolUse hook stopped the turn.\nThe stop hook stopped the turn.\nEnough." })
})

test("an app-server that dies while the tab is idle shows nothing, and closing the tab then starts no new one", async () => {
  const s = setup()
  await started(s)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  const shown = s.events.length
  s.codex.hangUp()
  await Bun.sleep(20)
  expect(s.events.length).toBe(shown)
  s.session.close()
  await Bun.sleep(20)
  expect(s.codex.launches).toBe(1)
  expect(s.codex.sent("thread/unsubscribe")).toEqual([])
})

const AT_CAPACITY = "Selected model is at capacity. Please try a different model."
const overloaded = (id = TURN, error: object = { message: AT_CAPACITY, codexErrorInfo: "serverOverloaded" }) => ["turn/completed", { threadId: THREAD, turn: turn("failed", { id, error }) }] as const

test("continues a turn the model was at capacity for, after a wait, with no new message", async () => {
  const s = setup()
  await started(s)
  const message = s.items()[0]!.id
  await fakeTime(async () => {
    s.codex.notify(...overloaded())
    await flush()
    expect(s.session.busy).toBe(true)
    expect(s.events.at(-1)).toEqual({ kind: "retry", attempt: 1, maxRetries: 5, delayMs: 2000, error: AT_CAPACITY })
    jest.advanceTimersByTime(2000 - 1)
    await flush()
    expect(s.codex.sent("turn/start")).toHaveLength(1)
    jest.advanceTimersByTime(1)
    await flush()
  })
  await until(() => s.codex.sent("turn/start").length === 2)
  const again = s.codex.sent("turn/start")[1]
  expect(again).toMatchObject({ threadId: THREAD, input: [], model: "gpt-6.1-sol" })
  expect(again).not.toHaveProperty("clientUserMessageId")
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "turn-2" }) })
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { id: "turn-2", durationMs: 5 }) })
  await until(() => !s.session.busy)
  expect(s.items().some((found) => found.type === "error")).toBe(false)
  expect(s.items().filter((found) => found.type === "result")).toEqual([{ type: "result", id: `result:${message}`, durationMs: 5, isError: false }])
  expect(s.events.filter((event) => event.kind === "status" && !event.busy)).toHaveLength(1)
})

test("gives up on a model at capacity after 5 retries, each wait twice the last up to 30 seconds", async () => {
  const s = setup()
  await started(s)
  const delays: number[] = []
  await fakeTime(async () => {
    for (let attempt = 1; attempt <= 6; attempt++) {
      const id = attempt === 1 ? TURN : `turn-${attempt}`
      if (attempt > 1) {
        await until(() => s.codex.sent("turn/start").length === attempt)
        s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id }) })
      }
      if (attempt === 2) {
        s.codex.notify("error", { threadId: THREAD, turnId: id, willRetry: false, error: { message: AT_CAPACITY, codexErrorInfo: "serverOverloaded" } })
        s.codex.notify(...overloaded(id, { message: AT_CAPACITY }))
      } else s.codex.notify(...overloaded(id))
      await flush()
      const retry = s.events.at(-1)
      if (retry?.kind !== "retry") break
      delays.push(retry.delayMs)
      jest.advanceTimersByTime(retry.delayMs)
      await flush()
    }
  })
  expect(delays).toEqual([2000, 4000, 8000, 16000, 30000])
  await until(() => !s.session.busy)
  expect(s.last("error")?.message).toBe(AT_CAPACITY)
  expect(s.last("result")).toMatchObject({ isError: true })
})

test("a Stop while a turn waits to retry a model at capacity ends the turn without another try", async () => {
  const s = setup()
  await started(s)
  await fakeTime(async () => {
    s.codex.notify(...overloaded())
    await flush()
    await s.session.interrupt()
    await flush()
    jest.advanceTimersByTime(60_000)
    await flush()
  })
  expect(s.session.busy).toBe(false)
  expect(s.codex.sent("turn/start")).toHaveLength(1)
  expect(s.codex.sent("turn/interrupt")).toEqual([])
  expect(s.last("error")?.message).toBe(AT_CAPACITY)
  expect(s.last("result")).toMatchObject({ isError: true, stopped: true })
})

test("closing a tab while its turn waits to retry a model at capacity tries no more, and lets the thread go", async () => {
  const s = setup()
  await started(s)
  await fakeTime(async () => {
    s.codex.notify(...overloaded())
    await flush()
    s.session.close()
    jest.advanceTimersByTime(60_000)
    await flush()
  })
  await until(() => s.codex.sent("thread/unsubscribe").length === 1)
  expect(s.codex.sent("turn/start")).toHaveLength(1)
})

test("a tab that resumes a thread another tab just closed waits until Codex has closed it", async () => {
  const s = setup({ resume: THREAD })
  await started(s)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  s.session.close()
  await until(() => s.codex.sent("thread/unsubscribe").length === 1)
  const next = new CodexSession(DIR, () => {}, { settings: SETTINGS, resume: THREAD, onSessionId: () => {} }, s.server, new ModelCatalog(s.server))
  next.send("Again")
  await Bun.sleep(20)
  expect(s.codex.sent("thread/resume")).toHaveLength(1)
  s.codex.notify("thread/closed", { threadId: THREAD })
  await until(() => s.codex.sent("thread/resume").length === 2)
})

async function withAgent() {
  const s = setup()
  s.codex.answer("thread/backgroundTerminals/terminate", { terminated: true })
  s.codex.answer("thread/backgroundTerminals/list", { data: [], nextCursor: null })
  await started(s)
  s.codex.notify(...recordedItem(s))
  const spawn = { type: "collabAgentToolCall", id: "call_spawn", tool: "spawnAgent", status: "completed", receiverThreadIds: ["child"], prompt: "Run the tests", agentsStates: {} }
  s.codex.notify(...item("item/completed", spawn))
  s.codex.notify("turn/started", { threadId: "child", turn: turn("inProgress", { id: "child-turn" }) })
  return s
}
const recordedItem = (s: ReturnType<typeof setup>) => item("item/started", { type: "userMessage", id: "u1", clientId: s.items()[0]!.id, content: [] })

test("Stop also stops the running turn of each agent Codex started", async () => {
  const s = await withAgent()
  s.codex.notify("item/started", { threadId: "child", turnId: "child-turn", item: { type: "subAgentActivity", id: "a2", kind: "started", agentThreadId: "idle", agentPath: "/root/b" } })
  s.codex.notify("turn/started", { threadId: "idle", turn: turn("inProgress", { id: "idle-turn" }) })
  s.codex.notify("turn/completed", { threadId: "idle", turn: turn("completed", { id: "idle-turn" }) })
  await Bun.sleep(5)
  await s.session.interrupt()
  await until(() => s.codex.sent("turn/interrupt").length === 2)
  expect(s.codex.sent("turn/interrupt")).toEqual([
    { threadId: THREAD, turnId: TURN },
    { threadId: "child", turnId: "child-turn" },
  ])
})

test("stops the running turn of one agent Codex started, by its thread's id, and leaves the thread's own turn running", async () => {
  const s = await withAgent()
  await Bun.sleep(5)
  await s.session.stopTasks(["child", "nobody"])
  expect(s.codex.sent("turn/interrupt")).toEqual([{ threadId: "child", turnId: "child-turn" }])
  expect(s.session.busy).toBe(true)
})

test("Stop ends the terminals the stopped turn and its agents opened, and leaves older ones running", async () => {
  const s = setup()
  s.codex.answer("thread/backgroundTerminals/terminate", { terminated: true })
  const live = new Set(["p-old", "p-new", "p-child"])
  s.codex.answer("thread/backgroundTerminals/list", () => ({ data: [...live].map((processId) => ({ processId })), nextCursor: null }))
  await started(s)
  s.codex.notify(...item("item/started", runningCommand("old", "p-old")))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  s.session.send("Again")
  await until(() => s.codex.sent("turn/start").length === 2)
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "turn-2" }) })
  s.codex.notify("item/started", { threadId: THREAD, turnId: "turn-2", item: runningCommand("new", "p-new") })
  s.codex.notify("item/completed", { threadId: THREAD, turnId: "turn-2", item: { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "completed", receiverThreadIds: ["child"], prompt: "Serve", agentsStates: {} } })
  s.codex.notify("turn/started", { threadId: "child", turn: turn("inProgress", { id: "child-turn" }) })
  s.codex.notify("item/started", { threadId: "child", turnId: "child-turn", item: runningCommand("child-cmd", "p-child") })
  await Bun.sleep(5)
  s.codex.answer("thread/backgroundTerminals/terminate", ({ processId }: { processId: string }) => {
    live.delete(processId)
    return { terminated: true }
  })
  await s.session.interrupt()
  await until(() => s.codex.sent("thread/backgroundTerminals/terminate").length === 2)
  expect(s.codex.sent("thread/backgroundTerminals/terminate")).toEqual([
    { threadId: THREAD, processId: "p-new" },
    { threadId: "child", processId: "p-child" },
  ])
  await until(() => commandResults(s, "new").length > 0)
  expect(commandResults(s, "new")).toEqual([expect.objectContaining({ result: expect.objectContaining({ stopped: true }) })])
  expect(commandResults(s, "old")).toEqual([])
})

test("shows Codex's plan as one step per turn, with each step and its status as its output", async () => {
  const s = setup()
  await started(s)
  s.codex.notify("turn/plan/updated", { threadId: THREAD, turnId: TURN, explanation: null, plan: [{ step: "Read the code", status: "inProgress" }, { step: "Fix the bug", status: "pending" }] })
  s.codex.notify("turn/plan/updated", { threadId: THREAD, turnId: TURN, explanation: "Found it.", plan: [{ step: "Read the code", status: "completed" }, { step: "Fix the bug", status: "inProgress" }] })
  await until(() => s.items().filter((item) => item.type === "tool").length === 2)
  const plans = s.items().filter((item) => item.type === "tool")
  expect(plans.map((plan) => plan.id)).toEqual([`plan:${TURN}`, `plan:${TURN}`])
  expect(plans[1]).toEqual({ type: "tool", id: `plan:${TURN}`, name: "UpdatePlan", summary: "Fix the bug", kind: "other", label: "Updated the plan", result: { output: "Found it.\n\n[x] Read the code\n[>] Fix the bug", isError: false } })
})

test("shows why Auto-review denied a command as the declined command's output", async () => {
  const s = setup()
  await started(s)
  const command = { type: "commandExecution", id: "exec-1", command: "rm -rf build", cwd: DIR, status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null }
  s.codex.notify(...item("item/started", command))
  s.codex.notify("item/autoApprovalReview/completed", { threadId: THREAD, turnId: TURN, reviewId: "r1", targetItemId: "exec-1", startedAtMs: 1, completedAtMs: 2, decisionSource: "agent", action: {}, review: { status: "denied", rationale: " It deletes files outside the task. " } })
  s.codex.notify(...item("item/completed", { ...command, status: "declined" }))
  await until(() => s.items().some((found) => found.type === "tool" && found.result !== undefined))
  expect(s.last("tool")).toMatchObject({ id: "exec-1", label: "Failed rm", result: { output: "Auto-review denied this command: It deletes files outside the task.", isError: true } })
})

test("clears stale context reading when contextCompaction completes", async () => {
  const s = setup()
  await started(s)
  s.codex.notify("thread/tokenUsage/updated", { threadId: THREAD, turnId: TURN, tokenUsage: { total: { totalTokens: 0 }, last: { totalTokens: 180_000 }, modelContextWindow: 200_000 } })
  s.codex.notify(...item("item/started", { type: "contextCompaction", id: "c1" }))
  s.codex.notify(...item("item/completed", { type: "contextCompaction", id: "c1" }))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  expect(s.events).toContainEqual({ kind: "context", reading: null })
})

test("compacts the thread on /compact, and does not go on with it when the model is at capacity", async () => {
  const s = setup()
  s.codex.answer("thread/compact/start", {})
  s.session.send(" /Compact ")
  await until(() => s.codex.sent("thread/compact/start").length > 0)
  expect(s.codex.sent("thread/compact/start")).toEqual([{ threadId: THREAD }])
  expect(s.codex.sent("turn/start")).toEqual([])
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  s.codex.notify(...item("item/started", { type: "contextCompaction", id: "c1" }))
  s.codex.notify(...overloaded())
  await until(() => !s.session.busy)
  expect(s.events.some((event) => event.kind === "retry")).toBe(false)
  expect(s.last("error")?.message).toBe(AT_CAPACITY)
  expect(s.last("result")).toBeDefined()
})

test("compacts the thread on /compact with more text, and says the text was not used", async () => {
  for (const [text, unused] of [["/compact keep the plan", "keep the plan"], ["/compact\n keep\nthe plan ", "keep\nthe plan"], ["/compact \n", undefined]] as const) {
    const s = setup()
    s.codex.answer("thread/compact/start", {})
    s.session.send(text)
    await until(() => s.codex.sent("thread/compact/start").length > 0 || s.codex.sent("turn/start").length > 0)
    expect(s.codex.sent("thread/compact/start")).toEqual([{ threadId: THREAD }])
    s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
    s.codex.notify(...item("item/completed", { type: "contextCompaction", id: "c1" }))
    s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
    await until(() => !s.session.busy)
    expect(s.codex.sent("turn/start")).toEqual([])
    expect(s.last("compaction")).toMatchObject({ status: "done" })
    expect(s.items().flatMap((i) => (i.type === "notice" ? [i.text] : []))).toEqual(unused ? [`Codex takes no text with /compact, so it did not use this:\n${unused}`] : [])
  }
})

test("rewinds the thread it has loaded in place, so its agents and terminals run on, and leaves a rewind to the first message to the window", async () => {
  const s = setup()
  await started(s)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  const turns = [{ id: "turn-2", items: [{ type: "userMessage", id: "i2", clientId: "comet-2", content: [] }] }, { id: TURN, items: [{ type: "userMessage", id: "i1", clientId: "comet-1", content: [] }] }]
  s.codex.answer("thread/turns/list", { data: turns, nextCursor: null })
  s.codex.answer("thread/revert", { thread: { id: THREAD } })
  expect(await s.session.rewind!("comet-2")).toEqual({ empty: false })
  expect(s.codex.sent("thread/revert")).toEqual([{ threadId: THREAD, beforeTurnId: "turn-2" }])
  expect(s.codex.sent("thread/resume")).toEqual([])
  expect(s.codex.sent("thread/unsubscribe")).toEqual([])
  expect(await s.session.rewind!("comet-1")).toEqual({ empty: true })
  expect(s.codex.sent("thread/revert")).toHaveLength(1)
})

test("loads a thread it has not loaded before it rewinds it in place", async () => {
  const s = setup({ resume: THREAD })
  s.codex.answer("thread/turns/list", { data: [{ id: "turn-2", items: [{ type: "userMessage", id: "i2", clientId: "comet-2", content: [] }] }, { id: TURN, items: [] }], nextCursor: null })
  s.codex.answer("thread/revert", { thread: { id: THREAD } })
  expect(await s.session.rewind!("comet-2")).toEqual({ empty: false })
  expect(s.codex.sent("thread/resume")).toHaveLength(1)
  expect(s.codex.sent("thread/revert")).toEqual([{ threadId: THREAD, beforeTurnId: "turn-2" }])
})

test("prompts instead of auto-approving an unparseable Comet elicitation, and blocks allow-session for mcp_call and mcp_read_resource", async () => {
  const s = setup({
    tools: {
      name: "comet",
      url: "http://127.0.0.1:9/mcp",
      authorization: "Bearer t",
      timeoutMs: 60_000,
      autoApprovedTools: ["list_agents", "mcp_search"],
      instructions: "",
    },
  })
  await started(s)

  const form = { type: "object", properties: { approve: { type: "boolean" } } }
  s.codex.ask(10, "mcpServer/elicitation/request", {
    threadId: THREAD,
    turnId: TURN,
    serverName: "comet",
    mode: "form",
    _meta: { persist: "session" },
    message: "Unusual comet request?",
    requestedSchema: form,
  })
  await until(() => s.last("permission")?.detail === "Unusual comet request?")
  expect(s.codex.reply(10)).toBeUndefined()
  expect(s.last("permission")).toMatchObject({ allowSession: false })
  s.session.answerPermission(s.last("permission")!.requestId, "allow-session")
  await until(() => s.codex.reply(10) !== undefined)
  expect(s.codex.reply(10)).toEqual({ id: 10, result: { action: "accept", content: {}, _meta: null } })

  for (const [id, toolName] of [
    [11, "mcp_call"],
    [12, "mcp_read_resource"],
  ] as const) {
    s.codex.ask(id, "mcpServer/elicitation/request", {
      threadId: THREAD,
      turnId: TURN,
      serverName: "comet",
      mode: "form",
      _meta: { tool_name: toolName, persist: "session" },
      message: `Allow comet to run ${toolName}?`,
      requestedSchema: form,
    })
    await until(() => s.last("permission")?.detail === `Allow comet to run ${toolName}?`)
    expect(s.last("permission")).toMatchObject({ allowSession: false })
    s.session.answerPermission(s.last("permission")!.requestId, "allow-session")
    await until(() => s.codex.reply(id) !== undefined)
    expect(s.codex.reply(id)).toEqual({ id, result: { action: "accept", content: {}, _meta: null } })
  }
})

test("forceStop settles open requests, running subagents, streaming replies, and only current-turn commands", async () => {
  const s = setup()
  await started(s)
  s.codex.answer("thread/backgroundTerminals/list", { data: [{ processId: "p-old" }], nextCursor: null })
  s.codex.notify(...item("item/started", runningCommand("old", "p-old")))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy && s.codex.sent("thread/backgroundTerminals/list").length > 0)

  s.session.send("Second")
  await until(() => s.codex.sent("turn/start").length === 2)
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "t2" }) })
  s.codex.notify("item/started", { threadId: THREAD, turnId: "t2", item: runningCommand("cur", "p-cur") })
  s.codex.notify("item/started", { threadId: THREAD, turnId: "t2", item: { type: "collabAgentToolCall", id: "ca1", tool: "spawnAgent", status: "completed", receiverThreadIds: ["sub-1"], prompt: "Scan" } })
  s.codex.notify("item/started", { threadId: THREAD, turnId: "t2", item: { type: "agentMessage", id: "msg-stream", text: "" } })
  s.codex.notify("item/agentMessage/delta", { threadId: THREAD, turnId: "t2", itemId: "msg-stream", delta: "Streamed bit" })
  s.codex.ask(99, "item/commandExecution/requestApproval", { kind: "command", threadId: THREAD, turnId: "t2", itemId: "perm-fs", command: "ls" })
  await until(() => s.last("permission")?.requestId === "perm-fs")

  void s.session.interrupt()
  expect(s.session.forceStop()).toBe(true)
  await until(() => s.codex.reply(99) !== undefined)
  expect(s.codex.reply(99)).toEqual({ id: 99, result: { decision: "decline" } })
  expect(s.events.findLast((e) => e.kind === "subagent.meta" && e.subagent.id === "sub-1")).toMatchObject({ subagent: { id: "sub-1", status: "stopped" } })
  expect(s.items().findLast((i) => i.id === "msg-stream")).toMatchObject({ type: "text", text: "Streamed bit", done: true, interrupted: true, interruptedReason: "stopped" })
  expect(commandResults(s, "cur")[0]).toMatchObject({ result: { stopped: true, isError: true } })
  expect(commandResults(s, "old")).toEqual([])
})

test("cancel on permissions and elicitation requests interrupts turn while decline does not", async () => {
  const s = setup()
  await started(s)
  s.codex.ask(1, "item/permissions/requestApproval", { threadId: THREAD, turnId: TURN, itemId: "perm-dec", cwd: DIR, reason: null, permissions: { network: { enabled: true } } })
  await until(() => s.last("permission")?.requestId === "perm-dec")
  s.session.answerPermission("perm-dec", "decline")
  await until(() => s.codex.reply(1) !== undefined)
  expect(s.codex.sent("turn/interrupt")).toHaveLength(0)

  s.codex.ask(2, "item/permissions/requestApproval", { threadId: THREAD, turnId: TURN, itemId: "perm-can", cwd: DIR, reason: null, permissions: { network: { enabled: true } } })
  await until(() => s.last("permission")?.requestId === "perm-can")
  s.session.answerPermission("perm-can", "cancel")
  await until(() => s.codex.reply(2) !== undefined && s.codex.sent("turn/interrupt").length === 1)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted") })
  await until(() => !s.session.busy)

  s.session.send("Next")
  await until(() => s.codex.sent("turn/start").length === 2)
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "t2" }) })
  s.codex.ask(3, "mcpServer/elicitation/request", { threadId: THREAD, turnId: "t2", serverName: "github", mode: "form", _meta: null, message: "Allow?", requestedSchema: { type: "object", properties: {} } })
  await until(() => s.last("permission")?.detail === "Allow?")
  s.session.answerPermission(s.last("permission")!.requestId, "cancel")
  await until(() => s.codex.reply(3) !== undefined && s.codex.sent("turn/interrupt").length === 2)
})

test("cancel on permission still terminates terminals without an unhandled rejection when turn/interrupt fails", async () => {
  const s = setup()
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => void unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  try {
    s.codex.answer("turn/interrupt", () => Promise.reject(new Error("turn already ended")))
    s.codex.answer("thread/backgroundTerminals/terminate", { terminated: true })
    s.codex.answer("thread/backgroundTerminals/list", { data: [], nextCursor: null })
    await started(s)
    s.codex.notify(...item("item/started", runningCommand("cmd-1", "p-1")))
    s.codex.ask(1, "item/permissions/requestApproval", { threadId: THREAD, turnId: TURN, itemId: "perm-fail", cwd: DIR, reason: null, permissions: { network: { enabled: true } } })
    await until(() => s.last("permission")?.requestId === "perm-fail")
    s.session.answerPermission("perm-fail", "cancel")
    await until(() => s.codex.sent("thread/backgroundTerminals/terminate").length === 1)
    await Bun.sleep(10)
    expect(unhandled).toEqual([])
    expect(commandResults(s, "cmd-1")).toEqual([expect.objectContaining({ result: expect.objectContaining({ stopped: true }) })])
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
})

test("forceStop during turn/start without closing still interrupts once turn/start answers, and forceStop before turn/start never sends it", async () => {
  const inFlight = setup()
  const start = held()
  inFlight.codex.answer("turn/start", start.answer)
  inFlight.session.send("Hello")
  await until(() => inFlight.codex.sent("turn/start").length === 1)
  void inFlight.session.interrupt()
  expect(inFlight.session.forceStop()).toBe(true)
  expect(inFlight.session.busy).toBe(false)
  start.give({ turn: turn("inProgress", { id: "turn-leaked", startedAt: null }) })
  await until(() => inFlight.codex.sent("turn/interrupt").length === 1)
  expect(inFlight.codex.sent("turn/interrupt")).toEqual([{ threadId: THREAD, turnId: "turn-leaked" }])

  const beforeStart = setup()
  const config = held()
  beforeStart.codex.answer("config/read", config.answer)
  beforeStart.session.send("Hello")
  await until(() => beforeStart.codex.sent("config/read").length === 1)
  void beforeStart.session.interrupt()
  expect(beforeStart.session.forceStop()).toBe(true)
  config.give({ config: {}, layers: null })
  await Bun.sleep(20)
  expect(beforeStart.codex.sent("turn/start")).toEqual([])
})

test("forceStop and close during turn/start interrupts the turn before unsubscribing", async () => {
  const s = setup()
  const start = held()
  const order: string[] = []
  s.codex.answer("turn/start", start.answer)
  s.codex.answer("turn/interrupt", () => {
    order.push("interrupt")
    return {}
  })
  s.codex.answer("thread/unsubscribe", () => {
    order.push("unsubscribe")
    return { status: "unsubscribed" }
  })
  s.session.send("Hello")
  await until(() => s.codex.sent("turn/start").length === 1)
  void s.session.interrupt()
  expect(s.session.forceStop()).toBe(true)
  s.session.close()
  await Bun.sleep(10)
  expect(order).toEqual([])
  start.give({ turn: turn("inProgress", { startedAt: null }) })
  await until(() => order.length === 2)
  expect(order).toEqual(["interrupt", "unsubscribe"])
})

test("late turn/started and turn/completed from a retry-stalled or force-stopped turn do not affect the next turn", async () => {
  const s1 = setup()
  await started(s1)
  await fakeTime(async () => {
    s1.codex.notify("error", { threadId: THREAD, turnId: TURN, willRetry: true, error: { message: "Reconnecting... 1/5" } })
    await flush()
    jest.advanceTimersByTime(10 * MINUTE)
    await flush()
  })
  expect(s1.session.busy).toBe(false)
  const secondStart = held()
  s1.codex.answer("turn/start", secondStart.answer)
  s1.session.send("Second")
  await until(() => s1.codex.sent("turn/start").length === 2)
  s1.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: TURN }) })
  s1.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted", { id: TURN }) })
  await Bun.sleep(10)
  expect(s1.session.busy).toBe(true)
  expect(s1.last("result")?.id).not.toBe(`result:${s1.items().findLast((i) => i.type === "user")!.id}`)

  secondStart.give({ turn: turn("inProgress", { id: "turn-2", startedAt: null }) })
  await until(() => s1.codex.sent("turn/start").length === 2)
  s1.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "turn-2" }) })
  s1.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { id: "turn-2" }) })
  await until(() => !s1.session.busy)
  expect(s1.last("result")?.isError).toBe(false)

  const s2 = setup()
  const firstStart = held()
  let starts = 0
  s2.codex.answer("turn/start", () => (starts++ === 0 ? firstStart.answer() : new Promise(() => {})))
  s2.session.send("First")
  await until(() => s2.codex.sent("turn/start").length === 1)
  void s2.session.interrupt()
  expect(s2.session.forceStop()).toBe(true)
  s2.session.send("Next")
  await until(() => s2.codex.sent("turn/start").length === 2)
  s2.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "turn-1" }) })
  s2.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted", { id: "turn-1" }) })
  await Bun.sleep(10)
  expect(s2.session.busy).toBe(true)
  firstStart.give({ turn: turn("inProgress", { id: "turn-1", startedAt: null }) })
  await until(() => s2.codex.sent("turn/interrupt").length === 1)
  s2.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted", { id: "turn-1" }) })
  await Bun.sleep(10)
  expect(s2.session.busy).toBe(true)
})

test("hangUp while idle emits error only when running subagents were lost", async () => {
  const quiet = setup()
  await started(quiet)
  quiet.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !quiet.session.busy)
  quiet.codex.hangUp()
  await Bun.sleep(10)
  expect(quiet.items().some((i) => i.type === "error")).toBe(false)

  const withSub = setup()
  await started(withSub)
  withSub.codex.notify(...item("item/completed", { type: "collabAgentToolCall", id: "ca-lost", tool: "spawnAgent", status: "completed", receiverThreadIds: ["bg-1"], prompt: "Work", agentsStates: {} }))
  withSub.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !withSub.session.busy)
  withSub.codex.hangUp()
  await until(() => withSub.items().some((i) => i.type === "error"))
  expect(withSub.last("error")?.message).toContain("subagents")
})

test("forwards normalized last and total token breakdown when tokenUsage includes them", async () => {
  const s = setup()
  await started(s)
  s.codex.notify("thread/tokenUsage/updated", {
    threadId: THREAD,
    turnId: TURN,
    tokenUsage: {
      last: { totalTokens: 40_000, inputTokens: 36_000, cachedInputTokens: 28_000, outputTokens: 4_000, reasoningOutputTokens: 1_200 },
      total: { totalTokens: 120_000, inputTokens: 105_000, cachedInputTokens: 80_000, outputTokens: 15_000, reasoningOutputTokens: 4_500 },
      modelContextWindow: 200_000,
    },
  })
  await until(() => s.events.some((event) => event.kind === "context"))
  expect(s.events.findLast((event) => event.kind === "context")).toEqual({
    kind: "context",
    reading: {
      percent: 20,
      tokens: 40_000,
      maxTokens: 200_000,
      model: "GPT-6.1-Sol",
      last: { inputTokens: 36_000, cachedInputTokens: 28_000, outputTokens: 4_000, reasoningTokens: 1_200 },
      total: { inputTokens: 105_000, cachedInputTokens: 80_000, outputTokens: 15_000, reasoningTokens: 4_500 },
    },
  })
})

test("names the model that runs with the context numbers: the default, the one Codex moved the turn to, and the next turn's", async () => {
  const s = setup()
  const models = () => s.events.flatMap((event) => (event.kind === "context" ? [event.reading?.model] : []))
  const report = async () => {
    const before = models().length
    s.codex.notify("thread/tokenUsage/updated", { threadId: THREAD, turnId: TURN, tokenUsage: { last: { totalTokens: 9 }, modelContextWindow: 200_000 } })
    await until(() => models().length > before)
  }
  await started(s)
  await report()
  s.codex.notify("model/rerouted", { threadId: THREAD, turnId: TURN, fromModel: "gpt-6.1-sol", toModel: "gpt-6-luna", reason: "highRiskCyberActivity" })
  await report()
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  s.session.send("Again")
  await until(() => s.codex.sent("turn/start").length === 2)
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  await report()
  expect(models()).toEqual(["GPT-6.1-Sol", "GPT-6-Luna", "GPT-6.1-Sol"])
})

test("names the model a compaction runs on, not the one picked for the next turn", async () => {
  const s = setup()
  const named = () => s.events.flatMap((event) => (event.kind === "context" && event.reading ? [event.reading.model] : []))
  const finish = async (id: string, compaction = false) => {
    const before = named().length
    s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id }) })
    if (compaction) s.codex.notify("item/completed", { threadId: THREAD, turnId: id, item: { type: "contextCompaction", id: `item-${id}` } })
    s.codex.notify("thread/tokenUsage/updated", { threadId: THREAD, turnId: id, tokenUsage: { last: { totalTokens: 9 }, modelContextWindow: 200_000 } })
    s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { id }) })
    await until(() => !s.session.busy && named().length > before)
  }
  const compact = async (count: number) => {
    s.session.send("/compact")
    await until(() => s.codex.sent("thread/compact/start").length === count)
    await finish(`compact-${count}`, true)
  }
  s.codex.answer("thread/compact/start", {})
  await started(s)
  await finish(TURN)
  await s.session.configure({ ...SETTINGS, model: "gpt-6-luna" })
  await compact(1)
  s.session.send("Again")
  await until(() => s.codex.sent("turn/start").length === 2)
  await finish(TURN)
  await s.session.configure(SETTINGS)
  await compact(2)
  expect(named()).toEqual(["GPT-6.1-Sol", "GPT-6.1-Sol", "GPT-6-Luna", "GPT-6-Luna"])
})

test("names the thread's model with the numbers Codex restores before the first turn starts", async () => {
  const s = setup({ resume: THREAD })
  s.session.send("Hello")
  await until(() => s.codex.sent("turn/start").length > 0)
  s.codex.notify("thread/tokenUsage/updated", { threadId: THREAD, turnId: "earlier", tokenUsage: { last: { totalTokens: 9 }, modelContextWindow: 200_000 } })
  await until(() => s.events.some((event) => event.kind === "context"))
  expect(s.events.findLast((event) => event.kind === "context")).toMatchObject({ reading: { model: "GPT-6.1-Sol" } })
})

const spin = async (ready: () => boolean) => {
  for (let i = 0; i < 200 && !ready(); i++) await Promise.resolve()
  expect(ready()).toBe(true)
}

test("restarts a hung app-server on turn/start timeout when a single tab owns it", async () => {
  const s = setup()
  const retryStart = held()
  let tries = 0
  s.codex.answer("turn/start", () => (tries++ === 0 ? new Promise(() => {}) : retryStart.answer()))
  await fakeTime(async () => {
    s.session.send("Hello")
    await spin(() => s.codex.sent("turn/start").length === 1)
    jest.advanceTimersByTime(2 * MINUTE)
    await flush()
  })
  expect(s.session.busy).toBe(false)
  expect(s.codex.running).toBe(0)
  expect(s.last("error")?.message).toContain("Comet stopped it")

  s.session.send("Retry")
  await until(() => s.codex.sent("turn/start").length === 2)
  expect(s.codex.launches).toBe(2)
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "turn-2" }) })
  await until(() => s.events.filter((e) => e.kind === "init").length >= 1)
  retryStart.give({ turn: turn("inProgress", { id: "turn-2", startedAt: null }) })
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { id: "turn-2" }) })
  await until(() => !s.session.busy)
  expect(s.last("result")?.isError).toBe(false)

  s.session.close()
  await until(() => s.codex.sent("thread/unsubscribe").length === 1)
  expect(s.codex.sent("thread/unsubscribe")).toEqual([{ threadId: THREAD }])
})

test("on a shared app-server, late turn/start answers after timeout interrupt the leaked turn and never hijack the next turn", async () => {
  const s = setup()
  s.server.own("other-tab", { notify: () => {}, request: () => undefined, lost: () => {} })
  const late1 = held()
  const start2 = held()
  const lateErr = held()
  const start3 = held()
  let tries = 0
  s.codex.answer("turn/start", () => {
    tries++
    if (tries === 1) return late1.answer()
    if (tries === 2) return start2.answer()
    if (tries === 3) return lateErr.answer()
    return start3.answer()
  })
  await fakeTime(async () => {
    s.session.send("First")
    await spin(() => s.codex.sent("turn/start").length === 1)
    jest.advanceTimersByTime(2 * MINUTE)
    await flush()
  })
  expect(s.session.busy).toBe(false)
  expect(s.codex.running).toBe(1)

  s.session.send("Second")
  await until(() => s.codex.sent("turn/start").length === 2)
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "late-turn-1" }) })
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { id: "late-turn-1" }) })
  await Bun.sleep(10)
  expect(s.session.busy).toBe(true)

  late1.give({ turn: turn("inProgress", { id: "late-turn-1", startedAt: null }) })
  await until(() => s.codex.sent("turn/interrupt").length === 1)
  expect(s.codex.sent("turn/interrupt")).toEqual([{ threadId: THREAD, turnId: "late-turn-1" }])
  expect(s.session.busy).toBe(true)

  start2.give({ turn: turn("inProgress", { id: "turn-2", startedAt: null }) })
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "turn-2" }) })
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { id: "turn-2" }) })
  await until(() => !s.session.busy)
  expect(s.last("result")?.isError).toBe(false)

  await fakeTime(async () => {
    s.session.send("Third")
    await spin(() => s.codex.sent("turn/start").length === 3)
    jest.advanceTimersByTime(2 * MINUTE)
    await flush()
  })
  s.session.send("Fourth")
  await until(() => s.codex.sent("turn/start").length === 4)
  lateErr.give(Promise.reject(new Error("late failure")))
  await Bun.sleep(10)
  start3.give({ turn: turn("inProgress", { id: "turn-4", startedAt: null }) })
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "turn-4" }) })
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { id: "turn-4" }) })
  await until(() => !s.session.busy)
  expect(s.last("result")?.isError).toBe(false)
})

test("late thread/start and thread/resume replies after shared-server timeout unsubscribe only unowned threads", async () => {
  const s = setup()
  s.server.own("other-tab", { notify: () => {}, request: () => undefined, lost: () => {} })
  const open1 = held()
  const open2 = held()
  let tries = 0
  s.codex.answer("thread/start", () => (tries++ === 0 ? open1.answer() : open2.answer()))
  await fakeTime(async () => {
    s.session.send("First")
    await spin(() => s.codex.sent("thread/start").length === 1)
    jest.advanceTimersByTime(2 * MINUTE)
    await flush()
  })
  open1.give({ thread: { id: "leaked-thread" }, model: "gpt-6.1-sol" })
  await until(() => s.codex.sent("thread/unsubscribe").length === 1)
  expect(s.codex.sent("thread/unsubscribe")).toEqual([{ threadId: "leaked-thread" }])

  const resumed = setup({ resume: THREAD })
  resumed.server.own("other-tab", { notify: () => {}, request: () => undefined, lost: () => {} })
  const lateResume = held()
  resumed.codex.answer("thread/resume", lateResume.answer)
  await fakeTime(async () => {
    resumed.session.send("First")
    await spin(() => resumed.codex.sent("thread/resume").length === 1)
    jest.advanceTimersByTime(2 * MINUTE)
    await flush()
  })
  resumed.server.own(THREAD, { notify: () => {}, request: () => undefined, lost: () => {} })
  lateResume.give({ thread: { id: THREAD }, model: "gpt-6.1-sol" })
  await Bun.sleep(15)
  expect(resumed.codex.sent("thread/unsubscribe")).toEqual([])
})

test("retry turn finishes when turn/completed arrives before turn/start resolves while an earlier turn is abandoned", async () => {
  const s = setup()
  s.server.own("other-tab", { notify: () => {}, request: () => undefined, lost: () => {} })
  const late1 = held()
  const retryStart = held()
  let tries = 0
  s.codex.answer("turn/start", () => (tries++ === 0 ? late1.answer() : retryStart.answer()))
  await fakeTime(async () => {
    s.session.send("First")
    await spin(() => s.codex.sent("turn/start").length === 1)
    jest.advanceTimersByTime(2 * MINUTE)
    await flush()
  })
  expect(s.session.busy).toBe(false)

  s.session.send("Retry")
  await until(() => s.codex.sent("turn/start").length === 2)
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "late-turn-1" }) })
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted", { id: "late-turn-1" }) })
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "turn-2" }) })
  s.codex.notify(...item("item/completed", { type: "agentMessage", id: "m-2", phase: "final_answer", text: "Finished early" }))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { id: "turn-2" }) })
  await Bun.sleep(10)
  expect(s.session.busy).toBe(true)

  retryStart.give({ turn: turn("inProgress", { id: "turn-2", startedAt: null }) })
  await until(() => !s.session.busy)
  expect(s.last("text")?.text).toBe("Finished early")
  expect(s.last("result")).toMatchObject({ id: `result:${s.items().findLast((i) => i.type === "user")!.id}`, isError: false })

  late1.give({ turn: turn("inProgress", { id: "late-turn-1", startedAt: null }) })
  await until(() => s.codex.sent("turn/interrupt").length === 1)
  expect(s.codex.sent("turn/interrupt")).toEqual([{ threadId: THREAD, turnId: "late-turn-1" }])
})

test("/compact finishes while an abandoned turn/start is pending and drains after late settlement", async () => {
  const s1 = setup()
  s1.server.own("other-tab", { notify: () => {}, request: () => undefined, lost: () => {} })
  const late1 = held()
  s1.codex.answer("turn/start", late1.answer)
  s1.codex.answer("thread/compact/start", {})
  await fakeTime(async () => {
    s1.session.send("First")
    await spin(() => s1.codex.sent("turn/start").length === 1)
    jest.advanceTimersByTime(2 * MINUTE)
    await flush()
  })
  expect(s1.session.busy).toBe(false)

  s1.session.send("/compact")
  await until(() => s1.codex.sent("thread/compact/start").length === 1)
  s1.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "late-turn-1" }) })
  s1.codex.notify("turn/completed", { threadId: THREAD, turn: turn("interrupted", { id: "late-turn-1" }) })
  s1.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "compact-1" }) })
  s1.codex.notify("item/started", { threadId: THREAD, turnId: "compact-1", item: { type: "contextCompaction", id: "c-1" } })
  s1.codex.notify("item/completed", { threadId: THREAD, turnId: "compact-1", item: { type: "contextCompaction", id: "c-1" } })
  s1.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { id: "compact-1" }) })
  await until(() => !s1.session.busy)
  expect(s1.events).toContainEqual({ kind: "context", reading: null })
  expect(s1.last("compaction")).toEqual({ type: "compaction", id: "c-1", status: "done" })
  expect(s1.last("result")).toMatchObject({ id: `result:${s1.items().findLast((i) => i.type === "user")!.id}`, isError: false })

  late1.give({ turn: turn("inProgress", { id: "late-turn-1", startedAt: null }) })
  await until(() => s1.codex.sent("turn/interrupt").length === 1)
  expect(s1.codex.sent("turn/interrupt")).toEqual([{ threadId: THREAD, turnId: "late-turn-1" }])

  const s2 = setup()
  s2.server.own("other-tab", { notify: () => {}, request: () => undefined, lost: () => {} })
  const late2 = held()
  s2.codex.answer("turn/start", late2.answer)
  s2.codex.answer("thread/compact/start", {})
  await fakeTime(async () => {
    s2.session.send("First")
    await spin(() => s2.codex.sent("turn/start").length === 1)
    jest.advanceTimersByTime(2 * MINUTE)
    await flush()
  })

  s2.session.send("/compact")
  await until(() => s2.codex.sent("thread/compact/start").length === 1)
  s2.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "late-turn-1" }) })
  s2.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { id: "late-turn-1" }) })
  s2.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "compact-2" }) })
  s2.codex.notify("turn/completed", { threadId: THREAD, turn: turn("failed", { id: "compact-2", error: { message: "compact failed" } }) })
  await Bun.sleep(10)
  expect(s2.session.busy).toBe(true)

  late2.give({ turn: turn("inProgress", { id: "late-turn-1", startedAt: null }) })
  await until(() => !s2.session.busy)
  expect(s2.last("error")?.message).toBe("compact failed")
  expect(s2.last("result")).toMatchObject({ isError: true })
  await until(() => s2.codex.sent("turn/interrupt").length === 1)
  expect(s2.codex.sent("turn/interrupt")).toEqual([{ threadId: THREAD, turnId: "late-turn-1" }])
})

test("/compact does not adopt a finished retry's buffered turn id once the abandoned start settles", async () => {
  const s = setup()
  s.server.own("other-tab", { notify: () => {}, request: () => undefined, lost: () => {} })
  const late = held()
  const retryStart = held()
  let tries = 0
  s.codex.answer("turn/start", () => (tries++ === 0 ? late.answer() : retryStart.answer()))
  s.codex.answer("thread/compact/start", {})
  await fakeTime(async () => {
    s.session.send("First")
    await spin(() => s.codex.sent("turn/start").length === 1)
    jest.advanceTimersByTime(2 * MINUTE)
    await flush()
  })

  s.session.send("Retry")
  await until(() => s.codex.sent("turn/start").length === 2)
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "turn-2" }) })
  retryStart.give({ turn: turn("inProgress", { id: "turn-2" }) })
  await until(() => s.codex.sent("turn/start").length === 2 && tries === 2)
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { id: "turn-2" }) })
  await until(() => !s.session.busy)

  s.session.send("/compact")
  await until(() => s.codex.sent("thread/compact/start").length === 1)
  late.give({ turn: turn("inProgress", { id: "late-turn-1", startedAt: null }) })
  await until(() => s.codex.sent("turn/interrupt").length === 1)
  s.codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress", { id: "compact-1" }) })
  s.codex.notify("item/completed", { threadId: THREAD, turnId: "compact-1", item: { type: "contextCompaction", id: "c-1" } })
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed", { id: "compact-1" }) })
  await until(() => !s.session.busy)
  expect(s.last("compaction")).toEqual({ type: "compaction", id: "c-1", status: "done" })
  expect(s.codex.sent("turn/interrupt")).toEqual([{ threadId: THREAD, turnId: "late-turn-1" }])
})

test("user interrupt propagates turn/interrupt errors while still terminating terminals", async () => {
  const s = setup()
  s.codex.answer("turn/interrupt", () => Promise.reject(new Error("interrupt RPC failed")))
  s.codex.answer("thread/backgroundTerminals/terminate", { terminated: true })
  s.codex.answer("thread/backgroundTerminals/list", { data: [], nextCursor: null })
  await started(s)
  s.codex.notify(...item("item/started", runningCommand("cmd-1", "p-1")))
  await expect(s.session.interrupt()).rejects.toThrow("interrupt RPC failed")
  expect(s.codex.sent("thread/backgroundTerminals/terminate")).toEqual([{ threadId: THREAD, processId: "p-1" }])
  expect(commandResults(s, "cmd-1")).toEqual([expect.objectContaining({ result: expect.objectContaining({ stopped: true }) })])
})

const spawned = (child: string) => item("item/completed", { type: "collabAgentToolCall", id: `call-${child}`, tool: "spawnAgent", status: "completed", senderThreadId: THREAD, receiverThreadIds: [child], prompt: "Find the bugs", model: null, reasoningEffort: null, agentsStates: { [child]: { status: "running", message: null } } })

test("a run that waits on a subagent, or whose turn runs, fails when the app-server goes away, and names the subagent", async () => {
  for (const idle of [true, false]) {
    const { codex, server } = setup(), ended: RunOutcome[] = []
    const runs = new SessionRuns({ open: (dir, emit, options) => new CodexSession(dir, emit, options, server, new ModelCatalog(server)) }, DIR, { settings: SETTINGS, onSessionId: () => {} }, { request: () => {}, ended: (outcome) => void ended.push(outcome) })
    runs.send({ text: "Go" })
    await until(() => codex.sent("turn/start").length > 0)
    codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
    codex.notify(...spawned("child"))
    codex.notify(...item("item/completed", { type: "agentMessage", id: "m1", text: "I will report later.", phase: null }))
    await until(() => runs.subagentIds.length === 1)
    if (idle) codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
    await until(() => runs.session.busy !== idle)
    expect(ended).toEqual([])
    codex.hangUp()
    await until(() => ended.length > 0)
    expect(ended).toEqual([{ status: "failed", error: "The agent's process ended. This work was lost when its process exited, and will not report back: the subagent “Find the bugs”.", lastAnswer: "I will report later." }])
    runs.close()
  }
})

test("a tab's thread shows an error, as before, when the app-server goes away while its subagent runs", async () => {
  const s = setup()
  await started(s)
  s.codex.notify(...spawned("child"))
  s.codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => !s.session.busy)
  s.codex.hangUp()
  await until(() => s.last("error") !== undefined)
  expect(s.last("error")).toMatchObject({ message: "Codex exited while its subagents were still running." })
  expect(s.events.findLast((event) => event.kind === "subagent.meta")).toMatchObject({ subagent: { id: "child", status: "stopped" } })
})

test("does not idle-unsubscribe while a subagent is running even if its turn/started arrived before claimAgents, then unsubscribes once it finishes", async () => {
  const codex = fakeAppServer()
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("thread/start", { thread: { id: THREAD }, model: "gpt-6.1-sol" })
  codex.answer("turn/start", { turn: turn("inProgress", { startedAt: null }) })
  codex.answer("thread/unsubscribe", { status: "unsubscribed" })
  codex.answer("thread/read", { thread: { id: "early-child", status: { type: "idle" } } })
  codex.answer("thread/backgroundTerminals/list", { data: [], nextCursor: null })
  codex.answer("config/read", { config: {}, layers: null })
  const server = new AppServer(codex.launch)
  const session = new CodexSession(DIR, () => {}, { settings: SETTINGS, onSessionId: () => {} }, server, new ModelCatalog(server), undefined, 40)
  session.send("Delegate")
  await until(() => codex.sent("turn/start").length === 1)
  codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  // Child turn/started arrives before claimAgents sees receiverThreadIds.
  codex.notify("turn/started", { threadId: "early-child", turn: turn("inProgress", { id: "t-child" }) })
  codex.notify(...spawned("early-child"))
  codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await Bun.sleep(120)
  expect(codex.sent("thread/unsubscribe")).toEqual([])

  codex.notify("turn/completed", { threadId: "early-child", turn: turn("completed", { id: "t-child" }) })
  await until(() => codex.sent("thread/unsubscribe").some((p) => p.threadId === THREAD), 1_000)
  session.close()
})

test("closing an idle session terminates background commands left from an earlier turn", async () => {
  const codex = fakeAppServer()
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("thread/start", { thread: { id: THREAD }, model: "gpt-6.1-sol" })
  codex.answer("turn/start", { turn: turn("inProgress", { startedAt: null }) })
  codex.answer("thread/backgroundTerminals/list", { data: [{ processId: "bg-1" }], nextCursor: null })
  codex.answer("thread/backgroundTerminals/terminate", { terminated: true })
  codex.answer("thread/unsubscribe", { status: "unsubscribed" })
  codex.answer("config/read", { config: {}, layers: null })
  const server = new AppServer(codex.launch)
  const session = new CodexSession(DIR, () => {}, { settings: SETTINGS, onSessionId: () => {} }, server, new ModelCatalog(server), undefined, 60_000)
  session.send("Start server")
  await until(() => codex.sent("turn/start").length === 1)
  codex.notify("turn/started", { threadId: THREAD, turn: turn("inProgress") })
  codex.notify(...item("item/started", { type: "commandExecution", id: "cmd-bg", command: "npm run dev", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, processId: "bg-1" }))
  codex.notify("turn/completed", { threadId: THREAD, turn: turn("completed") })
  await until(() => codex.sent("thread/backgroundTerminals/list").length === 1)
  await Bun.sleep(10)
  session.close()
  await until(() => codex.sent("thread/backgroundTerminals/terminate").length === 1, 1_000)
  expect(codex.sent("thread/backgroundTerminals/terminate")).toEqual([{ threadId: THREAD, processId: "bg-1" }])
})

test("letGo still unsubscribes a child when thread/backgroundTerminals/list fails after thread/read succeeds", async () => {
  const s = setup()
  s.codex.answer("thread/read", ({ threadId }: { threadId: string }) => ({ thread: { id: threadId, status: { type: "idle" } } }))
  s.codex.answer("thread/backgroundTerminals/list", () => { throw new Error("list unsupported") })
  await started(s)
  s.codex.notify(...spawned("child-list-fail"))
  await until(() => s.items().some((found) => found.id === "call-child-list-fail"))
  s.session.close()
  await until(() => s.codex.sent("thread/unsubscribe").map((p) => p.threadId).includes("child-list-fail"), 1_000)
})
