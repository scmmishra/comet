import { afterAll, beforeEach, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { instanceHome, instanceName, projectDataPath, readNewJsonlLinesAsync, writeJsonFile, writeJsonFileAsync, type JsonlCursor } from "./data-files"
import { tempFolder, useTempHome } from "../test-support"

useTempHome()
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

test("readNewJsonlLinesAsync reads multi-chunk >256 KiB lines linearly, preserves UTF-8 boundaries, resets on truncation, and tolerates unreadable files", async () => {
  const dir = tempFolder("jsonl-async")
  const path = join(dir, "transcript.jsonl")
  const cursor: JsonlCursor = { offset: 0 }
  let resets = 0

  expect(await readNewJsonlLinesAsync(path, cursor)).toEqual([])

  // Build one ~200 KiB line spanning multiple 64 KiB chunks with a 4-byte emoji split across the 65,536-byte boundary.
  const pad = 65_534
  const hugeLine = `${"a".repeat(pad)}🚀${"b".repeat(140_000)}`
  const secondLine = "short-line"
  writeFileSync(path, `${hugeLine}\n${secondLine}\n{"partial":`)

  const first = await readNewJsonlLinesAsync(path, cursor, { onReset: () => void resets++ })
  expect(resets).toBe(0)
  expect(first).toEqual([hugeLine, secondLine])
  expect(cursor.offset).toBe(Buffer.byteLength(`${hugeLine}\n${secondLine}\n`, "utf8"))

  // Truncation invokes onReset and resets offset.
  writeFileSync(path, "after-truncate\n")
  expect(await readNewJsonlLinesAsync(path, cursor, { onReset: () => void resets++ })).toEqual(["after-truncate"])
  expect(resets).toBe(1)

  // Unreadable file (EACCES on open) returns empty without rejecting.
  chmodSync(path, 0o000)
  try {
    expect(await readNewJsonlLinesAsync(path, cursor)).toEqual([])
  } finally {
    chmodSync(path, 0o644)
  }

  // Non-file path returns empty without rejecting.
  const folder = join(dir, "subdir")
  mkdirSync(folder)
  expect(await readNewJsonlLinesAsync(folder, cursor)).toEqual([])
})
