import { expect, test } from "bun:test"
import { chmodSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { which } from "./environment"
import { tempFolder } from "../test-support"

/** Files that may call Bun's spawn and which directly. `test-support.ts` runs only in tests, under the terminal's environment. */
const CORE_SRC = resolve(import.meta.dir, "..")
const ALLOWED = new Set(["platform/environment.ts", "test-support.ts"])

test("the core starts programs only through environment.ts", async () => {
  const offenders: string[] = []
  for await (const file of new Bun.Glob("**/*.ts").scan(CORE_SRC)) {
    const rel = file.replaceAll("\\", "/")
    if (rel.endsWith(".test.ts") || ALLOWED.has(rel)) continue
    if (/Bun\.(spawn|spawnSync|which)\b/.test(readFileSync(join(CORE_SRC, rel), "utf8"))) offenders.push(rel)
  }
  expect(offenders).toEqual([])
})

test("finds a program on the PATH as it is now, not as it was when the core started", () => {
  const folder = tempFolder("path")
  writeFileSync(join(folder, "comet-probe"), "#!/bin/sh\n")
  chmodSync(join(folder, "comet-probe"), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${folder}:${path}`
  try {
    expect(which("comet-probe")).toBe(join(folder, "comet-probe"))
  } finally {
    process.env.PATH = path
  }
})
