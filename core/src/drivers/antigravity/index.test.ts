import { afterAll, expect, spyOn, test } from "bun:test"
import type { AgentVersion } from "@comet/protocol"
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { AntigravitySession } from "./session"
import { tempFolder, until, useTempHome } from "../../test-support"
import type { DriverHost, DriverReading } from "../../engine/driver"
import { fakeAcpAgent, FAKE_OPTIONS } from "./test-agent"

const makeHost = (publish: DriverHost["publish"] = () => {}): DriverHost => ({
  coreVersion: "0.0.0",
  presenter: { serverName: "comet", visual: () => undefined, opened: () => undefined, summary: () => undefined, label: (t, s) => `${t} ${s}`.trim() },
  publish,
  compactIdle: () => false,
})
import { antigravityHome, EXECUTABLE, markInstalled, modelsPath, runtimeFolder, sessionLog, signInFolder } from "./home"
import { antigravityAgent } from "."
import { ModelCache } from "./models"

const FAKE_AGY = join(import.meta.dir, "../../../test/wire/fakes/antigravity.ts")

useTempHome()
const saved = { PATH: process.env.PATH, COMET_ANTIGRAVITY: process.env.COMET_ANTIGRAVITY }
process.env.PATH = ""
delete process.env.COMET_ANTIGRAVITY
afterAll(() => {
  process.env.PATH = saved.PATH
  if (saved.COMET_ANTIGRAVITY !== undefined) process.env.COMET_ANTIGRAVITY = saved.COMET_ANTIGRAVITY
})

function install(version: string) {
  mkdirSync(runtimeFolder(version), { recursive: true })
  writeFileSync(join(runtimeFolder(version), EXECUTABLE), "")
  markInstalled(version)
}

test("reads where Antigravity stands from its files and the keychain, then offers the update Google names", async () => {
  const readings: DriverReading[] = []
  const checked: AgentVersion = { installed: "1.5.8", latest: "1.5.9", updateAvailable: true, updatable: true }
  let signedIn = false
  const agent = antigravityAgent(makeHost((reading) => void readings.push(reading)), { checkForUpdate: async () => checked, hasSignIn: async () => signedIn })
  await agent.inspect()
  expect(readings.at(-1)).toEqual({ state: "missing", problem: "Install it to use the models of your Google account." })

  install("1.4.5")
  await agent.inspect()
  expect(readings.at(-1)).toEqual({ state: "missing", problem: "Comet now runs Google's Antigravity CLI, not the server it installed before. Install the CLI to go on." })

  install("1.5.8")
  await agent.inspect()
  const version = { installed: "1.5.8", updateAvailable: false, updatable: true }
  expect(readings).toContainEqual({ state: "signed-out", problem: "Sign in with your Google account to use its models.", version })
  await until(() => readings.at(-1)?.version === checked)
  expect(readings.at(-1)).toEqual({ version: checked })

  signedIn = true
  const cache = new ModelCache(modelsPath)
  cache.learn([{ ...FAKE_OPTIONS[0]!, currentValue: "claude-sonnet" }], false)
  const models = cache.learn(FAKE_OPTIONS, true)
  await agent.inspect()
  expect(readings).toContainEqual({ state: "ready", problem: undefined, version, models })
  expect(agent.features).toEqual(["steer", "rewind", "restore-files", "fork", "rename", "delete", "install", "sign-in", "mcp", "slash-commands"])
  expect(agent.drawsVisuals).toBe(true)
  expect(agent.escapesMidPromptSlashCommands).toBe(true)
  expect(agent.features).not.toContain("native-restore-files")
  expect(await agent.commands!("/repo")).toEqual([])
  expect(agent.open("/repo", () => {}, { settings: { agent: "antigravity", model: "default", permissionMode: "default" }, onSessionId: () => {}, ephemeral: true })).toBeInstanceOf(AntigravitySession)
})

const LINK = "COMET_ANTIGRAVITY_SIGN_IN https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A40123%2F"

/** Antigravity signed in from a terminal, whose models Comet has not seen. Each launch takes the next fake. */
function signedInOutside(...fakes: ReturnType<typeof fakeAcpAgent>[]) {
  rmSync(modelsPath(), { force: true })
  install("1.5.8")
  const readings: DriverReading[] = [], launched: string[] = []
  const agent = antigravityAgent(makeHost((reading) => void readings.push(reading)), {
    checkForUpdate: async (installed) => ({ installed, updateAvailable: false, updatable: true }), hasSignIn: async () => true,
    launch: (dir) => (launched.push(dir), fakes[launched.length - 1]!.process),
  })
  return { agent, readings, launched, labels: () => readings.findLast((reading) => reading.models)?.models?.map((model) => model.label) }
}

test("reads the models of an agy signed in outside Comet in the background, once", async () => {
  const id = "0b6f7c1e-8a2d-4c3b-9e1f-2a3b4c5d6e7f", log = sessionLog(id), opens = Promise.withResolvers<void>()
  mkdirSync(join(log, ".."), { recursive: true })
  writeFileSync(log, "")
  const modes = { currentModeId: "default", availableModes: [{ id: "default" }, { id: "auto" }] }
  const fake = fakeAcpAgent({ "session/new": async () => (await opens.promise, { sessionId: id, configOptions: FAKE_OPTIONS, modes }) })
  const { agent, readings, launched, labels } = signedInOutside(fake)
  await agent.inspect()
  expect([readings[0]?.state, labels()]).toEqual(["ready", ["Default"]])
  await agent.inspect()
  opens.resolve()
  await until(() => !existsSync(log))
  expect(labels()).toEqual(["Default", "Gemini Pro", "Claude Sonnet"])
  expect(readings.findLast((reading) => reading.models)?.models?.[1]).toMatchObject({ efforts: ["low", "high"], permissionModes: ["default", "auto"] })
  expect(fake.sent("session/set_config_option").map(({ value }) => value)).toEqual(["claude-sonnet", "gemini-pro"])
  expect(await fake.process.exited).toBe(1)
  await agent.inspect()
  expect(launched).toEqual([signInFolder()])
})

test("ends the background read when agy asks for a sign-in, and says nothing of it", async () => {
  const fake = fakeAcpAgent({ authenticate: () => (fake.printError(LINK), new Promise(() => {})) })
  const { agent, readings, labels, launched } = signedInOutside(fake)
  await agent.inspect()
  await fake.process.exited
  await Bun.sleep(0)
  expect([labels(), readings.some((reading) => reading.signInLink || reading.problem || reading.state === "signed-out")]).toEqual([["Default"], false])
  await agent.inspect()
  expect(launched).toHaveLength(1)
})

test("a background read that an update cut short runs again after it, also when it had learned some models", async () => {
  const cut = fakeAcpAgent({ "session/set_config_option": () => new Promise(() => {}) }), whole = fakeAcpAgent()
  const { agent, launched, readings } = signedInOutside(cut, whole)
  const fetcher = spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"))
  try {
    await agent.inspect()
    await until(() => cut.sent("session/set_config_option").length === 1)
    await expect(agent.update!()).rejects.toThrow()
  } finally { fetcher.mockRestore() }
  await agent.inspect()
  await whole.process.exited
  expect(launched).toHaveLength(2)
  expect(readings.findLast((reading) => reading.models)?.models?.map(({ label }) => label)).toEqual(["Default", "Gemini Pro", "Claude Sonnet"])
  expect(new ModelCache(modelsPath).complete).toBe(true)
})

test("a sign-in waits until the background read's agy has exited, and a closed core starts no read", async () => {
  const reading = fakeAcpAgent({ authenticate: () => new Promise(() => {}) }), signIn = fakeAcpAgent()
  let readingExited = false
  void reading.process.exited.then(() => (readingExited = true))
  const { agent, launched, labels } = signedInOutside(reading, signIn)
  await agent.inspect()
  await until(() => reading.sent("authenticate").length === 1)
  const signingIn = agent.signIn!(new AbortController().signal)
  expect(launched).toHaveLength(1)
  await signingIn
  expect([readingExited, launched.length, labels()]).toEqual([true, 2, ["Default", "Gemini Pro", "Claude Sonnet"]])

  const last = fakeAcpAgent({ authenticate: () => new Promise(() => {}) }), closing = signedInOutside(last)
  await closing.agent.inspect()
  closing.agent.close()
  await last.process.exited
  await closing.agent.inspect()
  expect(closing.launched).toHaveLength(1)
})

test("offers no update for an agy that COMET_ANTIGRAVITY names, since Comet did not install it", async () => {
  const program = join(tempFolder("antigravity-override"), "agy")
  writeFileSync(program, "")
  chmodSync(program, 0o755)
  const readings: DriverReading[] = []
  const checked: string[] = []
  const agent = antigravityAgent(makeHost((reading) => void readings.push(reading)), { checkForUpdate: async (installed) => (checked.push(installed), { installed, updateAvailable: true, updatable: true }), hasSignIn: async () => true })
  process.env.COMET_ANTIGRAVITY = program
  try {
    await agent.inspect()
  } finally {
    delete process.env.COMET_ANTIGRAVITY
  }
  expect(readings).toEqual([{ state: "ready", problem: undefined, version: { updateAvailable: false, updatable: false }, models: expect.any(Array) }])
  expect(checked).toEqual([])
})

test("offers no update for the user's agy on the PATH, and says when Google has a newer one", async () => {
  const program = join(tempFolder("antigravity-path"), "agy")
  writeFileSync(program, "#!/bin/sh\necho 1.5.20\n", { mode: 0o755 })
  const readings: DriverReading[] = []
  const checked: [string, boolean][] = []
  const newer: AgentVersion = { installed: "1.5.20", latest: "1.5.21", updateAvailable: true, updatable: false }
  const agent = antigravityAgent(makeHost((reading) => void readings.push(reading)), { checkForUpdate: async (installed, updatable) => (checked.push([installed, updatable]), newer), hasSignIn: async () => true })
  process.env.PATH = join(program, "..")
  try {
    await agent.inspect()
  } finally {
    process.env.PATH = ""
  }
  expect(readings[0]).toEqual({ state: "ready", problem: undefined, version: { installed: "1.5.20", updateAvailable: false, updatable: false }, models: expect.any(Array) })
  expect(checked).toEqual([["1.5.20", false]])
  await until(() => readings.at(-1)?.version === newer)
})

test("deletes a session's files once the process that writes them has exited", async () => {
  const id = "0b6f7c1e-8a2d-4c3b-9e1f-2a3b4c5d6e7f", log = sessionLog(id), folder = tempFolder("antigravity-late")
  const program = join(folder, "agy"), started = join(folder, "started"), wrote = join(folder, "wrote")
  mkdirSync(join(log, ".."), { recursive: true })
  writeFileSync(program, `#!/bin/sh\ntrap '/bin/sleep 0.2; echo late > "${log}"; echo > "${wrote}"; exit 0' TERM\necho > "${started}"\nwhile :; do /bin/sleep 0.02; done\n`, { mode: 0o755 })
  const agent = antigravityAgent(makeHost())
  process.env.COMET_ANTIGRAVITY = program
  try {
    const session = agent.open(folder, () => {}, { settings: { agent: "antigravity", model: "default", permissionMode: "default" }, onSessionId: () => {}, resume: id })
    session.send("Hello")
    await until(() => existsSync(started))
    session.close()
  } finally {
    delete process.env.COMET_ANTIGRAVITY
  }
  await agent.threads.delete!(folder, id)
  expect([wrote, log].map((file) => existsSync(file))).toEqual([true, false])
})

test("reports the plan usage agy reads", async () => {
  const program = join(tempFolder("antigravity-usage"), "agy")
  const bucket = { id: "gemini-5h", window: "5h", remaining_fraction: 0.5, reset_time: "1970-01-01T00:00:00Z" }
  writeFileSync(program, `#!/bin/sh\necho '${JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets: [bucket] }] } } })}'\n`, { mode: 0o755 })
  const readings: DriverReading[] = []
  const agent = antigravityAgent(makeHost((reading) => void readings.push(reading)))
  process.env.COMET_ANTIGRAVITY = program
  try {
    await agent.refreshUsage()
  } finally {
    delete process.env.COMET_ANTIGRAVITY
  }
  expect(readings).toEqual([{ usage: { windows: [{ id: "gemini-5h", label: "Gemini Models · Session", percent: 50 }] } }])
})

test("says the user's agy on the PATH is too old when Comet has no install of its own to run instead", async () => {
  rmSync(antigravityHome(), { recursive: true, force: true })
  const program = join(tempFolder("antigravity-old"), "agy")
  writeFileSync(program, "#!/bin/sh\necho 1.4.0\n", { mode: 0o755 })
  const readings: DriverReading[] = []
  const agent = antigravityAgent(makeHost((reading) => void readings.push(reading)), { hasSignIn: async () => true })
  process.env.PATH = join(program, "..")
  try {
    await agent.inspect()
  } finally {
    process.env.PATH = ""
  }
  expect(readings).toEqual([{ state: "missing", problem: "The agy on your PATH is version 1.4.0, and Comet runs 1.5.1 or newer. Update it, or install Comet's own." }])
})

test("skips refreshUsage when runtime is missing or transitions from ready to signed-out", async () => {
  const folder = tempFolder("antigravity-skip-usage")
  const marker = join(folder, "ran")
  const program = join(folder, "agy")
  writeFileSync(program, `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 })

  const missing = antigravityAgent(makeHost(), { hasSignIn: async () => true })
  process.env.COMET_ANTIGRAVITY = join(folder, "missing-agy")
  try {
    await missing.inspect()
    await missing.refreshUsage()
  } finally {
    delete process.env.COMET_ANTIGRAVITY
  }
  expect(existsSync(marker)).toBe(false)

  let signedIn = true
  const agent = antigravityAgent(makeHost(), { hasSignIn: async () => signedIn })
  process.env.COMET_ANTIGRAVITY = program
  try {
    await agent.inspect()
    signedIn = false
    await agent.inspect()
    await agent.refreshUsage()
  } finally {
    delete process.env.COMET_ANTIGRAVITY
  }
  expect(existsSync(marker)).toBe(false)
})

test("skips refreshUsage after first signed-out inspect and after failed signIn, then resumes once signed in", async () => {
  const folder = tempFolder("antigravity-signed-out-first")
  const marker = join(folder, "ran")
  const program = join(folder, "agy")
  writeFileSync(program, `#!/bin/sh\necho ran >> "${marker}"\necho '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"G","buckets":[{"id":"b1","window":"5h","remaining_fraction":0.5}]}]}}}'\n`, { mode: 0o755 })

  let signedIn = false
  const agent = antigravityAgent(makeHost(), {
    hasSignIn: async () => signedIn,
    launch: () => { throw new Error("sign-in failed") },
  })
  process.env.COMET_ANTIGRAVITY = program
  try {
    await agent.inspect()
    await agent.refreshUsage()
    expect(existsSync(marker)).toBe(false)

    await expect(agent.signIn!(new AbortController().signal)).rejects.toThrow("sign-in failed")
    await agent.inspect()
    await agent.refreshUsage()
    expect(existsSync(marker)).toBe(false)

    signedIn = true
    await agent.inspect()
    await agent.refreshUsage()
    expect(existsSync(marker)).toBe(true)
  } finally {
    delete process.env.COMET_ANTIGRAVITY
  }
})

test("drops the plan usage when a message finds agy signed out, and reads it no more", async () => {
  const folder = tempFolder("antigravity-signed-out-by-message")
  const reads = join(folder, "reads"), program = join(folder, "agy")
  writeFileSync(program, `#!/bin/sh\n[ "$1" = usage ] && echo read >> "${reads}"\nexec "${process.execPath}" "${FAKE_AGY}" "$@"\n`, { mode: 0o755 })
  let known: DriverReading = {}
  const agent = antigravityAgent(makeHost((reading) => void (known = { ...known, ...reading })), {
    checkForUpdate: async (installed) => ({ installed, updateAvailable: false, updatable: false }),
    hasSignIn: async () => true,
  })
  process.env.COMET_ANTIGRAVITY = program
  let session: ReturnType<typeof agent.open> | undefined
  try {
    await agent.inspect()
    await agent.refreshUsage()
    expect(known.usage?.windows.map((w) => w.percent)).toEqual([40])

    session = agent.open(folder, () => {}, { settings: { agent: "antigravity", model: "default", permissionMode: "default" }, onSessionId: () => {}, ephemeral: true })
    session.send("[sign-out]")
    await until(() => known.state === "signed-out")
    expect(known.usage).toBeUndefined()
    await agent.refreshUsage()
    expect(known.usage).toBeUndefined()
    expect(readFileSync(reads, "utf8")).toBe("read\n")
  } finally {
    session?.close()
    agent.close()
    delete process.env.COMET_ANTIGRAVITY
  }
})
