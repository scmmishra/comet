import { expect, test } from "bun:test"
import type { DriverReading } from "../../engine/driver"
import { until } from "../../test-support"
import { CodexMissing } from "./executable"
import { codexAgent, type CodexOptions } from "./index"
import type { Launch } from "./server"
import { fakeAppServer, MODELS } from "./test-app-server"

/** A lookup of npm that never answers, so a test that is not about it sees only what Codex reports. */
const UNANSWERED = () => new Promise<never>(() => {})

function agent(launch?: Launch, options: CodexOptions = {}) {
  const codex = fakeAppServer()
  codex.answer("config/read", { config: {}, layers: null })
  const readings: DriverReading[] = []
  const made = codexAgent({ coreVersion: "0.0.0", presenter: { serverName: "comet", visual: () => undefined, summary: () => undefined, label: (t, s) => `${t} ${s}`.trim() }, publish: (reading) => void readings.push(reading), compactIdle: () => false }, launch ?? codex.launch, { checkForUpdate: UNANSWERED, ...options })
  return { codex, readings, agent: made }
}

const LIMITS = { limitId: "codex", limitName: null, primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1794428685 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1795015485 } }

test("reads the version, the ChatGPT account and the models", async () => {
  const { codex, readings, agent: codexComet } = agent()
  codex.answer("account/read", { account: { type: "chatgpt", email: "ada@example.com", planType: "plus", workspaceName: "Analytical" }, requiresOpenaiAuth: true })
  codex.answer("model/list", ({ cursor }: { cursor?: string }) => (cursor ? { data: MODELS.slice(1), nextCursor: null } : { data: MODELS.slice(0, 1), nextCursor: "2" }))
  await codexComet.inspect()
  expect(readings[0]).toEqual({ version: { installed: "0.167.0", updateAvailable: false, updatable: false } })
  // A refresh would sign Codex in again on every look at Settings.
  expect(codex.sent("account/read")).toEqual([{ refreshToken: false }])
  expect(readings[1]).toMatchObject({ state: "ready", problem: undefined, account: { email: "ada@example.com", plan: "plus", organization: "Analytical" } })
  expect(readings[1]!.models!.map((model) => model.value)).toEqual(["default", "gpt-6.1-sol", "gpt-6-luna"])
  expect(readings.some((reading) => reading.state === "ready" && reading.models === undefined)).toBe(false)
})

test("says when npm has a newer Codex, once npm answers", async () => {
  const newer = { installed: "0.167.0", latest: "0.168.0", updateAvailable: true, updatable: false }
  const checked: string[] = []
  const { codex, readings, agent: codexComet } = agent(undefined, {
    checkForUpdate: async (installed) => {
      checked.push(installed)
      return newer
    },
  })
  codex.answer("account/read", { account: null, requiresOpenaiAuth: true })
  await codexComet.inspect()
  await until(() => readings.some((reading) => reading.version?.latest))
  expect(checked).toEqual(["0.167.0"])
  expect(readings).toContainEqual({ version: newer })
})

test("describes Default by the model the user's Codex config runs", async () => {
  const { codex, readings, agent: codexComet } = agent()
  codex.answer("account/read", { account: { type: "apiKey" }, requiresOpenaiAuth: true })
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("config/read", { config: { model: "gpt-6-luna" }, layers: null })
  await codexComet.inspect()
  // Settings lists the models for every project, so it reads the user's config, not a project's.
  expect(codex.sent("config/read")).toEqual([{ includeLayers: false }])
  expect(readings.at(-1)!.models![0]).toMatchObject({ value: "default", label: "Default", runs: "GPT-6-Luna", description: "GPT-6-Luna model" })
})

test("reads the models once more after Codex has refreshed its catalog", async () => {
  const { codex, readings, agent: codexComet } = agent(undefined, { catalogRefreshMs: 0 })
  codex.answer("account/read", { account: { type: "apiKey" }, requiresOpenaiAuth: true })
  codex.answer("model/list", { data: MODELS.slice(1), nextCursor: null })
  await codexComet.inspect()
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  await until(() => readings.filter((reading) => reading.models).length === 2)
  expect(readings.at(-1)!.models!.map((model) => model.value)).toEqual(["default", "gpt-6.1-sol", "gpt-6-luna"])
  // Only the first look waits for the refresh.
  await codexComet.inspect()
  await Bun.sleep(5)
  expect(codex.sent("model/list")).toHaveLength(3)
})

test("says how to install Codex when Comet finds none", async () => {
  const { readings, agent: codexComet } = agent(() => {
    throw new CodexMissing()
  })
  await codexComet.inspect()
  expect(readings).toEqual([{ state: "missing", problem: "Install the Codex CLI so `codex` is on your PATH." }])
})

test("fails the look when Codex cannot start for another reason than being missing", async () => {
  const { readings, agent: codexComet } = agent(() => {
    throw new Error("spawn failed")
  })
  await expect(codexComet.inspect()).rejects.toThrow("spawn failed")
  expect(readings).toEqual([])
})

test("says how to sign in when Codex has no account, and names other ways of signing in", async () => {
  const { codex, readings, agent: codexComet } = agent()
  codex.answer("account/read", { account: null, requiresOpenaiAuth: true })
  await codexComet.inspect()
  expect(readings.at(-1)).toEqual({ state: "signed-out", problem: "Sign in with your ChatGPT account to use its models.", account: undefined })
  codex.answer("account/read", { account: { type: "apiKey" }, requiresOpenaiAuth: true })
  codex.answer("model/list", { data: [], nextCursor: null })
  await codexComet.inspect()
  expect(readings).toContainEqual(expect.objectContaining({ state: "ready", problem: undefined, account: { method: "an API key" }, models: expect.any(Array) }))
  codex.answer("account/read", { account: { type: "amazonBedrock", usesCodexManagedCredentials: true }, requiresOpenaiAuth: true })
  await codexComet.inspect()
  expect(readings).toContainEqual(expect.objectContaining({ state: "ready", problem: undefined, account: { method: "Amazon Bedrock" }, models: expect.any(Array) }))
  expect(readings.some((reading) => reading.state === "ready" && reading.models === undefined)).toBe(false)
})

test("counts Codex ready with no account when its config needs no OpenAI sign-in, such as a custom model provider", async () => {
  const { codex, readings, agent: codexComet } = agent()
  codex.answer("account/read", { account: null, requiresOpenaiAuth: false })
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  await codexComet.inspect()
  expect(readings[1]).toMatchObject({ state: "ready", problem: undefined, account: undefined })
  expect(readings[1]!.models!.map((model) => model.value)).toEqual(["default", "gpt-6.1-sol", "gpt-6-luna"])
  expect(readings.some((reading) => reading.state === "ready" && reading.models === undefined)).toBe(false)
})

test("signs in to ChatGPT in the browser, and keeps the page for the user to open again", async () => {
  const opened: string[] = []
  const { codex, readings, agent: codexComet } = agent(undefined, { open: (link) => void opened.push(link) })
  const page = "https://auth.openai.com/oauth/authorize?state=s"
  codex.answer("account/login/start", () => {
    codex.notify("account/login/completed", { loginId: "login-1", success: true })
    return { type: "chatgpt", loginId: "login-1", authUrl: page }
  })
  await codexComet.signIn!(new AbortController().signal)
  expect(opened).toEqual([page])
  expect(readings).toContainEqual({ signInLink: page })
})

test("reads plan usage by window, and keeps it current from Codex's updates", async () => {
  const { codex, readings, agent: codexComet } = agent(undefined, { usageIntervalMs: 0 })
  codex.answer("account/read", { account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null }, requiresOpenaiAuth: true })
  codex.answer("account/rateLimits/read", { rateLimits: LIMITS })
  await codexComet.refreshUsage()
  expect(readings.at(-1)).toEqual({
    usage: {
      windows: [
        { id: "primary", label: "Session", percent: 12, resetsAt: new Date(1794428685 * 1000).toISOString() },
        { id: "secondary", label: "This week", percent: 40, resetsAt: new Date(1795015485 * 1000).toISOString() },
      ],
    },
  })
  // An update for another limit is not shown. One for this limit keeps the windows it leaves out.
  codex.notify("account/rateLimits/updated", { rateLimits: { ...LIMITS, limitId: "gpt-6-sol", primary: { usedPercent: 90, windowDurationMins: 120, resetsAt: null } } })
  codex.notify("account/rateLimits/updated", { rateLimits: { limitId: null, primary: { usedPercent: 15, windowDurationMins: 360, resetsAt: null }, secondary: null } })
  await until(() => readings.length === 2)
  expect(readings.at(-1)!.usage!.windows.map(({ label, percent }) => [label, percent])).toEqual([["6 hours", 15], ["This week", 40]])
  codex.answer("account/rateLimits/read", { rateLimits: { limitId: "codex", primary: null, secondary: null } })
  await codexComet.refreshUsage()
  expect(readings.at(-1)).toEqual({ usage: undefined })
})

test("skips refreshUsage after inspect finds missing or signed-out state and clears stale usage on sign-out", async () => {
  const { readings, agent: missingAgent } = agent(() => {
    throw new CodexMissing()
  })
  await missingAgent.inspect()
  const countMissing = readings.length
  await missingAgent.refreshUsage()
  expect(readings).toHaveLength(countMissing)

  const { codex, readings: signedReadings, agent: codexComet } = agent(undefined, { usageIntervalMs: 0 })
  codex.answer("account/read", { account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null }, requiresOpenaiAuth: true })
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("account/rateLimits/read", { rateLimits: LIMITS })
  await codexComet.inspect()
  await codexComet.refreshUsage()
  expect(signedReadings.at(-1)?.usage).toBeDefined()

  codex.answer("account/read", { account: null, requiresOpenaiAuth: true })
  await codexComet.inspect()
  expect(signedReadings).toContainEqual({ usage: undefined })
  const sentBefore = codex.sent("account/read").length
  await codexComet.refreshUsage()
  expect(codex.sent("account/read")).toHaveLength(sentBefore)
})

test("offers Codex capabilities cleanly without per-harness skill lists", () => {
  const { agent: codexComet } = agent()
  expect(codexComet).toMatchObject({
    features: ["steer", "rewind", "live-rewind", "restore-files", "fork", "rename", "delete", "mcp", "slash-commands", "structured-output", "sign-in", "stop-subagents"],
    builtinCommands: [{ name: "compact" }],
    movesThreads: true,
    drawsVisuals: true,
  })
})

test("opens each session on the one app-server, and ends it when Comet closes", async () => {
  const { codex, agent: codexComet } = agent()
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("config/read", { config: {}, layers: null })
  codex.answer("thread/start", { thread: { id: "thread-1" }, model: "gpt-6.1-sol" })
  codex.answer("turn/start", { turn: { id: "turn-1", items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt: null, completedAt: null, durationMs: null } })
  const session = codexComet.open("/code/web", () => undefined, { settings: { agent: "codex", model: "default", permissionMode: "default" }, onSessionId: () => undefined })
  session.send("Hello")
  await until(() => codex.sent("turn/start").length > 0)
  expect(codex.sent("thread/start")[0]).toMatchObject({ cwd: "/code/web" })
  expect(codex.launches).toBe(1)
  codexComet.close()
  // The next need starts a new app-server.
  codex.answer("thread/list", { data: [], nextCursor: null })
  await codexComet.threads.list("/code/web")
  expect(codex.launches).toBe(2)
})
