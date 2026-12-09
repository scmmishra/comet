import { expect, test } from "bun:test"
import { chmodSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { discoverCommands, parseMiseTasks, parseProcfile } from "./command-sources"
import { tempFolder } from "../../test-support"

/** A project with a Procfile.dev and package.json scripts run by pnpm. */
function project() {
  const dir = tempFolder("sources")
  writeFileSync(join(dir, "Procfile.dev"), "web: bin/rails s\n")
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { dev: "vite", build: "vite build" } }))
  writeFileSync(join(dir, "pnpm-lock.yaml"), "")
  return dir
}

test("reads a Procfile's processes and skips comments", () => {
  expect(parseProcfile("web: bundle exec rails s -p 3000\n# a note\n\nworker: bundle exec sidekiq\n")).toEqual([
    { name: "web", command: "bundle exec rails s -p 3000" },
    { name: "worker", command: "bundle exec sidekiq" },
  ])
})

test("reads mise's tasks, without hidden ones or option-like names", () => {
  const json = JSON.stringify([{ name: "dev" }, { name: "secret", hide: true }, { name: "--all" }, { name: "lint fix" }])
  expect(parseMiseTasks(json)).toEqual([
    { name: "dev", command: "mise run dev" },
    { name: "lint fix", command: "mise run 'lint fix'" },
  ])
  expect(parseMiseTasks("not json")).toEqual([])
  expect(parseMiseTasks(JSON.stringify({ dev: { run: "vite" } }))).toEqual([])
  expect(parseMiseTasks(JSON.stringify([null, { name: 3 }, { name: "" }, { name: "dev" }]))).toEqual([{ name: "dev", command: "mise run dev" }])
})

test("finds Procfiles and package.json scripts, run with the lockfile's package manager", async () => {
  const sources = await discoverCommands(project(), new Set())
  expect(sources.find((source) => source.name === "Procfile.dev")?.commands).toEqual([{ name: "web", command: "bin/rails s" }])
  expect(sources.find((source) => source.name === "package.json")?.commands).toEqual([
    { name: "dev", command: "pnpm run dev" },
    { name: "build", command: "pnpm run build" },
  ])
})

test("reads a Procfile beside other files, which add nothing though they look like one", async () => {
  const dir = tempFolder("sources")
  writeFileSync(join(dir, "Procfile"), "web: bin/rails s\n")
  writeFileSync(join(dir, "docker-compose.yml"), 'version: "3.8"\n')
  const sources = await discoverCommands(dir, new Set())
  expect(sources.map((source) => source.name)).toEqual(["Procfile"])
})

test("runs scripts with npm without a lockfile, and with yarn beside yarn.lock", async () => {
  const dir = tempFolder("sources")
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }))
  expect((await discoverCommands(dir, new Set()))[0]?.commands).toEqual([{ name: "dev", command: "npm run dev" }])
  writeFileSync(join(dir, "yarn.lock"), "")
  expect((await discoverCommands(dir, new Set()))[0]?.commands).toEqual([{ name: "dev", command: "yarn run dev" }])
})

test("a package.json without scripts adds nothing", async () => {
  for (const json of [{ name: "web" }, { scripts: null }]) {
    const dir = tempFolder("sources")
    writeFileSync(join(dir, "package.json"), JSON.stringify(json))
    expect(await discoverCommands(dir, new Set())).toEqual([])
  }
})

test("asks the login shell for mise's tasks, and offers none when the shell cannot start", async () => {
  const shell = process.env.SHELL
  const dir = tempFolder("sources")
  // A shell that answers as `mise tasks ls --json` does.
  const fake = join(tempFolder("shell"), "sh")
  writeFileSync(fake, `#!/bin/sh\nprintf '%s' '${JSON.stringify([{ name: "dev" }])}'\n`)
  chmodSync(fake, 0o755)
  try {
    process.env.SHELL = fake
    expect(await discoverCommands(dir, new Set())).toEqual([{ name: "mise", commands: [{ name: "dev", command: "mise run dev" }] }])
    process.env.SHELL = join(dir, "missing-shell")
    expect(await discoverCommands(dir, new Set())).toEqual([])
  } finally {
    process.env.SHELL = shell
  }
})

test("leaves out commands already saved, and a source with nothing left", async () => {
  const sources = await discoverCommands(project(), new Set(["bin/rails s", "pnpm run dev"]))
  expect(sources.find((source) => source.name === "Procfile.dev")).toBeUndefined()
  expect(sources.find((source) => source.name === "package.json")?.commands).toEqual([{ name: "build", command: "pnpm run build" }])
})
