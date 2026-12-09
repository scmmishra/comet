import { afterAll, beforeEach, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { instanceHome, instanceName, projectDataPath, writeJsonFile, writeJsonFileAsync } from "./data-files"
import { tempFolder, useTempHome } from "../test-support"

useTempHome()
// A dev Comet's shell sets COMET_INSTANCE, so each test starts without it and the file puts it back.
const instance = process.env.COMET_INSTANCE
beforeEach(() => delete process.env.COMET_INSTANCE)
afterAll(() => (instance === undefined ? delete process.env.COMET_INSTANCE : (process.env.COMET_INSTANCE = instance)))

test("names a project's data file after the folder and a hash of its path", () => {
  expect(projectDataPath("commands", "/work/chatwoot")).toMatch(/commands\/chatwoot-[0-9a-f]{8}\.json$/)
  expect(projectDataPath("commands", "/work/chatwoot")).not.toBe(projectDataPath("commands", "/other/chatwoot"))
})

test("keeps the installed Comet's own files in the Comet folder, and a dev Comet's in a folder of its own", () => {
  const home = process.env.COMET_HOME!
  expect([instanceHome(), instanceName()]).toEqual([home, "main"])
  process.env.COMET_INSTANCE = "dev"
  expect([instanceHome(), instanceName()]).toEqual([join(home, "dev"), "dev"])
})

test("writes a JSON file into a folder it makes, and leaves no temporary file", () => {
  const folder = join(tempFolder("data"), "a", "b")
  writeJsonFile(join(folder, "window.json"), { tabs: [1] })
  expect(JSON.parse(readFileSync(join(folder, "window.json"), "utf8"))).toEqual({ tabs: [1] })
  expect(readdirSync(folder)).toEqual(["window.json"])
  expect(existsSync(join(folder, "window.json.tmp"))).toBe(false)
})

test("writes JSON asynchronously and handles concurrent writes without temp file collisions", async () => {
  const folder = join(tempFolder("data-async"), "nested")
  const target = join(folder, "window.json")
  await writeJsonFileAsync(target, { ok: true })
  expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ ok: true })

  await Promise.all(Array.from({ length: 12 }, (_, step) => writeJsonFileAsync(target, { step })))
  const written = JSON.parse(readFileSync(target, "utf8")) as { step: number }
  expect(typeof written.step).toBe("number")
  expect(readdirSync(folder)).toEqual(["window.json"])
})
