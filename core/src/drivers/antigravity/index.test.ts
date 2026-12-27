import { afterAll, expect, test } from "bun:test"
import type { AgentVersion } from "@comet/protocol"
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { AntigravitySession } from "./session"
import { tempFolder, until, useTempHome } from "../../test-support"
import type { DriverHost, DriverReading } from "../../engine/driver"
import { FAKE_OPTIONS } from "./test-agent"

const makeHost = (publish: DriverHost["publish"] = () => {}): DriverHost => ({
  coreVersion: "0.0.0",
  presenter: { serverName: "comet", visual: () => undefined, summary: () => undefined, label: (t, s) => `${t} ${s}`.trim() },
  publish,
  compactIdle: () => false,
})
import { antigravityHome, EXECUTABLE, markInstalled, modelsPath, runtimeFolder, sessionLog } from "./home"
import { antigravityAgent } from "."
import { ModelCache } from "./models"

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
  const models = new ModelCache(modelsPath).learn(FAKE_OPTIONS, true)
  await agent.inspect()
  expect(readings).toContainEqual({ state: "ready", problem: undefined, version, models })
  expect(agent.features).toEqual(["steer", "rewind", "restore-files", "fork", "rename", "delete", "install", "sign-in", "mcp", "slash-commands"])
  expect(agent.drawsVisuals).toBe(true)
  expect(agent.escapesMidPromptSlashCommands).toBe(true)
  expect(agent.features).not.toContain("native-restore-files")
  expect(await agent.commands!("/repo")).toEqual([])
  expect(agent.open("/repo", () => {}, { settings: { agent: "antigravity", model: "default", permissionMode: "default" }, onSessionId: () => {}, ephemeral: true })).toBeInstanceOf(AntigravitySession)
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
