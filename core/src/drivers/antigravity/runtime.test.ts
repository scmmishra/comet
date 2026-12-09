import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, useTempHome } from "../../test-support"
import { antigravityHome, EXECUTABLE, geminiHome, markInstalled, runtimeFolder } from "./home"
import { askPathRuntime, environment, launch, onlyServerInstalled, resolveRuntime } from "./runtime"
import { BROWSER_COMMAND } from "./sign-in-link"

useTempHome()

const saved = { PATH: process.env.PATH, COMET_ANTIGRAVITY: process.env.COMET_ANTIGRAVITY }
beforeEach(() => {
  process.env.PATH = ""
  delete process.env.COMET_ANTIGRAVITY
  rmSync(antigravityHome(), { recursive: true, force: true })
})
afterEach(() => {
  process.env.PATH = saved.PATH
  if (saved.COMET_ANTIGRAVITY === undefined) delete process.env.COMET_ANTIGRAVITY
  else process.env.COMET_ANTIGRAVITY = saved.COMET_ANTIGRAVITY
})

/** A program in a new folder, by name, that runs `script`. */
function program(name: string, script = "") {
  const path = join(tempFolder("antigravity-bin"), name)
  writeFileSync(path, `#!/bin/sh\n${script}\n`)
  chmodSync(path, 0o755)
  return path
}

/** Installs a version as Comet would, finished or not. */
function install(version: string, finished = true) {
  mkdirSync(runtimeFolder(version), { recursive: true })
  writeFileSync(join(runtimeFolder(version), EXECUTABLE), "")
  if (finished) markInstalled(version)
}

test("runs the newest finished install of the CLI, never the ACP server an earlier Comet installed", () => {
  install("1.4.5")
  expect(resolveRuntime()).toBeUndefined()
  expect(onlyServerInstalled()).toBe(true)
  install("1.5.7")
  install("1.5.10")
  install("1.6.0", false)
  expect(resolveRuntime()).toEqual({ command: join(runtimeFolder("1.5.10"), EXECUTABLE), version: "1.5.10", own: true })
  expect(onlyServerInstalled()).toBe(false)
})

test("runs COMET_ANTIGRAVITY first, by name on the PATH or by path, with no version Comet knows", async () => {
  install("1.5.9")
  const agy = program("agy", "echo 1.5.20")
  process.env.PATH = join(agy, "..")
  await askPathRuntime()
  process.env.COMET_ANTIGRAVITY = "other"
  const other = program("other")
  process.env.PATH = `${join(other, "..")}:${join(agy, "..")}`
  expect(resolveRuntime()).toEqual({ command: other })
  process.env.COMET_ANTIGRAVITY = join(agy, "..", "missing")
  expect(resolveRuntime()).toBeUndefined()
})

/** An `agy` on the PATH that says it is `version`. */
function agyOnPath(version: string) {
  const agy = program("agy", `[ "$1" = --version ] && echo ${version}`)
  process.env.PATH = join(agy, "..")
  return agy
}

test("runs the user's agy on the PATH once it says it is a version Comet runs, before Comet's own install", async () => {
  install("1.5.9")
  const own = { command: join(runtimeFolder("1.5.9"), EXECUTABLE), version: "1.5.9", own: true as const }
  const agy = agyOnPath("1.5.20")
  // Until Comet has asked its version, an agy on the PATH gives way to Comet's install.
  expect(resolveRuntime()).toEqual(own)
  await askPathRuntime()
  expect(resolveRuntime()).toEqual({ command: agy, version: "1.5.20" })
  // One older than Comet runs gives way to Comet's install.
  agyOnPath("1.5.0")
  await askPathRuntime()
  expect(resolveRuntime()).toEqual(own)
})

test("runs an agy on the PATH whose version is not known only when Comet has no install of its own", async () => {
  const agy = agyOnPath("1.5.20")
  // Comet asks in the background, so the next start knows.
  expect(resolveRuntime()).toEqual({ command: agy })
  await askPathRuntime()
  expect(resolveRuntime()).toEqual({ command: agy, version: "1.5.20" })
  const silent = program("agy", "exit 1")
  process.env.PATH = join(silent, "..")
  await askPathRuntime()
  expect(resolveRuntime()).toEqual({ command: silent })
  install("1.5.9")
  expect(resolveRuntime()).toMatchObject({ version: "1.5.9", own: true })
  // An old one is never run.
  rmSync(runtimeFolder("1.5.9"), { recursive: true })
  agyOnPath("1.4.5")
  await askPathRuntime()
  expect(resolveRuntime()).toBeUndefined()
})

test("starts the CLI's ACP server in Comet's own Gemini folder, without the user's Google credentials", async () => {
  const args = join(tempFolder("antigravity-args"), "args")
  const agy = program("agy", `printf '%s\\n' "$@" > '${args}'`)
  const started = launch({ command: agy }, tempFolder("antigravity-project"))
  await started.exited
  expect(readFileSync(args, "utf8").trim().split("\n")).toEqual(["acp", "--gemini-dir", geminiHome(), "--app-data-dir", "antigravity-acp"])
  const env = environment()
  // A variable set to undefined is removed from what the CLI inherits.
  for (const name of ["GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_HOME", "AGY_ACP_FORCE_FILE_STORAGE", "AGY_ACP_ENABLE_OAUTH", "AGY_ACP_CCPA_PROJECT"]) expect(name in env && env[name] === undefined).toBe(true)
  expect(env.BROWSER).toBe(BROWSER_COMMAND)
  expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true")
})
