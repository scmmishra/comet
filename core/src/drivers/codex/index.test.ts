import { afterEach, expect, setSystemTime, test } from "bun:test"
import type { ModelOption } from "@comet/protocol"
import type { DriverReading } from "../../engine/driver"
import { Agents } from "../../engine/registry"
import { LoopStore } from "../../engine/store"
import { until } from "../../test-support"
import { CodexMissing } from "./runtime"
import { codexAgent, type CodexOptions } from "./index"
import type { Launch } from "./server"
import { fakeAppServer, MODELS } from "./test-app-server"

afterEach(() => setSystemTime())

const UNANSWERED = () => new Promise<never>(() => {})

function agent(launch?: Launch, options: CodexOptions = {}) {
  const codex = fakeAppServer()
  codex.answer("config/read", { config: {}, layers: null })
  const readings: DriverReading[] = []
  const made = codexAgent({ coreVersion: "0.0.0", presenter: { serverName: "comet", visual: () => undefined, opened: () => undefined, summary: () => undefined, label: (t, s) => `${t} ${s}`.trim() }, publish: (reading) => void readings.push(reading), compactIdle: () => false }, launch ?? codex.launch, { checkForUpdate: UNANSWERED, ...options })
  return { codex, readings, agent: made }
}

const LIMITS = { limitId: "codex", limitName: null, primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1794428685 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1795015485 } }

test("reads the version, the ChatGPT account and the models", async () => {
  const { codex, readings, agent: codexComet } = agent()
  codex.answer("account/read", { account: { type: "chatgpt", email: "ada@example.com", planType: "plus", workspaceName: "Analytical" }, requiresOpenaiAuth: true })
  codex.answer("model/list", ({ cursor }: { cursor?: string }) => (cursor ? { data: MODELS.slice(1), nextCursor: null } : { data: MODELS.slice(0, 1), nextCursor: "2" }))
  await codexComet.inspect()
  expect(readings[0]).toEqual({ version: { installed: "0.167.0", updateAvailable: false, updatable: false } })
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
  expect(codex.sent("config/read")).toEqual([{ includeLayers: false }])
  expect(readings.at(-1)!.models![0]).toMatchObject({ value: "default", label: "Default", runs: "GPT-6-Luna", description: "GPT-6-Luna model" })
})

test("lists the models as a folder's own Codex config runs them, and none before Codex is ready or without its answer", async () => {
  const { codex, readings, agent: codexComet } = agent()
  expect(await codexComet.models!("/code/fast")).toBeNull()
  codex.answer("account/read", { account: { type: "apiKey" }, requiresOpenaiAuth: true })
  codex.answer("model/list", { data: [], nextCursor: null })
  codex.answer("config/read", ({ cwd }: { cwd?: string }) => ({ config: cwd === "/code/fast" ? { service_tier: "fast", model_reasoning_effort: "high" } : {}, layers: null }))
  await codexComet.inspect()
  expect(await codexComet.models!("/code/fast")).toBeNull()
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  await codexComet.inspect()
  const shown = (models: readonly ModelOption[] | null | undefined) => models?.map((m) => [m.value, m.defaultFast, m.defaultEffort])
  expect(shown(await codexComet.models!("/code/fast"))).toEqual([["default", true, "high"], ["gpt-6.1-sol", true, "low"], ["gpt-6-luna", undefined, "high"]])
  expect(shown(await codexComet.models!("/code/plain"))).toEqual(shown(readings.at(-1)!.models))
  expect(codex.sent("config/read").at(-1)).toEqual({ includeLayers: false, cwd: "/code/plain" })
  codex.answer("config/read", () => { throw new Error("No such folder") })
  expect(await codexComet.models!("/code/gone")).toBeNull()
})

test("reads the models once more after Codex has refreshed its catalog", async () => {
  const { codex, readings, agent: codexComet } = agent(undefined, { catalogRefreshMs: 0 })
  codex.answer("account/read", { account: { type: "apiKey" }, requiresOpenaiAuth: true })
  codex.answer("model/list", { data: MODELS.slice(1), nextCursor: null })
  await codexComet.inspect()
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  await until(() => readings.filter((reading) => reading.models).length === 2)
  expect(readings.at(-1)!.models!.map((model) => model.value)).toEqual(["default", "gpt-6.1-sol", "gpt-6-luna"])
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

test("offers Codex's capabilities, and lists /compact before the skills Codex finds in a folder", async () => {
  const { codex, agent: codexComet } = agent()
  expect(codexComet).toMatchObject({
    features: ["steer", "rewind", "live-rewind", "restore-files", "fork", "rename", "delete", "mcp", "slash-commands", "structured-output", "sign-in", "stop-subagents"],
    movesThreads: true,
    drawsVisuals: true,
  })
  codex.answer("skills/list", { data: [{ cwd: "/code/web", skills: [{ name: "review", description: "Reviews.", scope: "user", enabled: true, pluginId: null, path: "/skills/review/SKILL.md" }], errors: [] }] })
  expect((await codexComet.commands!("/code/web"))!.map((skill) => skill.name)).toEqual(["compact", "review"])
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
  expect(codex.running).toBe(0)
  codex.answer("thread/list", { data: [], nextCursor: null })
  await expect(codexComet.threads.list(["/code/web"])).rejects.toThrow("The connection was closed.")
  expect(codex.launches).toBe(1)
})

test("does not respawn an idle-closed app-server on refreshUsage and suppresses post-close callbacks", async () => {
  const { codex, readings, agent: codexComet } = agent(undefined, { usageIntervalMs: 0, catalogRefreshMs: 20 })
  codex.answer("account/read", { account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null }, requiresOpenaiAuth: true })
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  const futureReset = Math.floor(Date.now() / 1000) + 3600
  codex.answer("account/rateLimits/read", { rateLimits: { ...LIMITS, primary: { ...LIMITS.primary, resetsAt: futureReset }, secondary: { ...LIMITS.secondary, resetsAt: futureReset } } })
  await codexComet.inspect()
  await codexComet.refreshUsage()
  expect(codex.launches).toBe(1)

  codex.hangUp()
  await Bun.sleep(10)
  await codexComet.refreshUsage()
  expect(codex.launches).toBe(1)

  codexComet.close()
  const countAfterClose = readings.length
  await Bun.sleep(40)
  await codexComet.inspect()
  await codexComet.refreshUsage()
  expect(readings).toHaveLength(countAfterClose)
  expect(codex.launches).toBe(1)
})

test("marks usageChecked even when refreshUsage rejects so a disconnected server is not respawned", async () => {
  const { codex, agent: codexComet } = agent(undefined, { usageIntervalMs: 0 })
  codex.answer("account/read", () => { throw new Error("offline") })
  await expect(codexComet.refreshUsage()).rejects.toThrow("offline")
  expect(codex.launches).toBe(1)
  codex.hangUp()
  await Bun.sleep(10)
  await codexComet.refreshUsage()
  expect(codex.launches).toBe(1)
})

test("closes an unused app-server right after a signed-out inspect and skips repeated update checks for the same version", async () => {
  const checked: string[] = []
  const { codex, readings, agent: codexComet } = agent(undefined, {
    checkForUpdate: async (installed) => {
      checked.push(installed)
      return { installed, updateAvailable: false, updatable: false }
    },
  })
  codex.answer("account/read", { account: null, requiresOpenaiAuth: true })
  await codexComet.inspect()
  await Bun.sleep(0)
  expect(codex.running).toBe(0)
  expect(checked).toEqual(["0.167.0"])
  const versionPublishes = () => readings.filter((r) => r.version?.installed === "0.167.0" && r.version.updateAvailable === false)
  const firstCount = versionPublishes().length

  await codexComet.inspect()
  await Bun.sleep(0)
  expect(codex.running).toBe(0)
  expect(checked).toEqual(["0.167.0"])
  expect(versionPublishes()).toHaveLength(firstCount)
})

test("refreshes expired Codex usage once after idle-close and closes the unused server right after", async () => {
  setSystemTime(new Date(1_700_000_000_000))
  const { codex, readings, agent: codexComet } = agent(undefined, { usageIntervalMs: 0 })
  codex.answer("account/read", { account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null }, requiresOpenaiAuth: true })
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("account/rateLimits/read", {
    rateLimits: {
      limitId: "codex",
      limitName: null,
      primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: 1_700_000_060 },
      secondary: null,
    },
  })
  await codexComet.inspect()
  await codexComet.refreshUsage()
  expect(codex.launches).toBe(1)
  expect(readings.at(-1)?.usage?.windows[0]?.percent).toBe(80)

  codex.hangUp()
  await Bun.sleep(10)
  setSystemTime(new Date(1_700_000_030_000))
  await codexComet.refreshUsage()
  expect(codex.launches).toBe(1)

  setSystemTime(new Date(1_700_000_120_000))
  codex.answer("account/rateLimits/read", {
    rateLimits: {
      limitId: "codex",
      limitName: null,
      primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1_700_018_000 },
      secondary: null,
    },
  })
  await codexComet.refreshUsage()
  expect(codex.launches).toBe(2)
  expect(readings.at(-1)?.usage?.windows[0]?.percent).toBe(0)
  expect(codex.running).toBe(0)

  await codexComet.refreshUsage()
  expect(codex.launches).toBe(2)
})

test("backs off expired-usage wakes after a failed refresh instead of respawning on every poll", async () => {
  setSystemTime(new Date(1_700_000_000_000))
  const { codex, readings, agent: codexComet } = agent(undefined, { usageIntervalMs: 0 })
  codex.answer("account/read", { account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null }, requiresOpenaiAuth: true })
  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("account/rateLimits/read", {
    rateLimits: {
      limitId: "codex",
      limitName: null,
      primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: 1_700_000_060 },
      secondary: null,
    },
  })
  await codexComet.inspect()
  await codexComet.refreshUsage()
  expect(codex.launches).toBe(1)

  codex.hangUp()
  await Bun.sleep(10)
  setSystemTime(new Date(1_700_000_120_000))
  codex.answer("account/rateLimits/read", () => { throw new Error("offline") })
  await expect(codexComet.refreshUsage()).rejects.toThrow("offline")
  expect(codex.launches).toBe(2)
  expect(codex.running).toBe(0)

  setSystemTime(new Date(1_700_000_240_000))
  await codexComet.refreshUsage()
  expect(codex.launches).toBe(2)

  setSystemTime(new Date(1_700_000_120_000 + 16 * 60_000))
  codex.answer("account/rateLimits/read", {
    rateLimits: {
      limitId: "codex",
      limitName: null,
      primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1_700_018_000 },
      secondary: null,
    },
  })
  await codexComet.refreshUsage()
  expect(codex.launches).toBe(3)
  expect(readings.at(-1)?.usage?.windows[0]?.percent).toBe(0)
  expect(codex.running).toBe(0)
})

test("re-inspecting a signed-out Codex via Agents closes idle app-server and never clobbers a concurrent signIn", async () => {
  const codex = fakeAppServer()
  codex.answer("config/read", { config: {}, layers: null })
  codex.answer("account/read", { account: null, requiresOpenaiAuth: true })
  const store = new LoopStore(":memory:")
  const page = "https://auth.openai.com/oauth/authorize?state=concurrent"
  const agents = new Agents(
    () => {},
    { coreVersion: "0.0.0", compactIdle: () => false },
    { codex: (host) => codexAgent(host, codex.launch, { checkForUpdate: UNANSWERED, open: () => {} }) },
    { store, signedOutInspectMs: 20 },
  )
  try {
    agents.send(() => {})
    await until(() => agents.info("codex")?.state === "signed-out")
    expect(codex.running).toBe(0)

    await Bun.sleep(30)
    const gate = Promise.withResolvers<void>()
    let gatedArrived = false
    codex.answer("account/read", async () => {
      gatedArrived = true
      await gate.promise
      return { account: null, requiresOpenaiAuth: true }
    })
    agents.refreshUsage()
    await until(() => gatedArrived)

    const finishLogin = Promise.withResolvers<void>()
    codex.answer("account/login/start", () => {
      void finishLogin.promise.then(() => codex.notify("account/login/completed", { loginId: "login-c", success: true }))
      return { type: "chatgpt", loginId: "login-c", authUrl: page }
    })
    const signingIn = agents.run("codex", "signIn")
    await until(() => agents.info("codex")?.signInLink === page)

    gate.resolve()
    await Bun.sleep(20)
    expect(agents.info("codex")).toMatchObject({ state: "signing-in", signInLink: page })

    codex.answer("account/read", { account: { type: "chatgpt", email: "a@example.com", planType: "plus", workspaceName: null }, requiresOpenaiAuth: true })
    codex.answer("model/list", { data: MODELS, nextCursor: null })
    finishLogin.resolve()
    await signingIn
    expect(agents.info("codex")?.state).toBe("ready")
  } finally {
    agents.close()
    store.close()
  }
})
