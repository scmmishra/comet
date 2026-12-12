import { afterEach, describe, expect, test } from "bun:test"
import type { CoreMessage } from "@comet/protocol"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { startWireWorld, type WireTestWorld } from "./harness"

type Entries = Extract<CoreMessage, { type: "fs.entries" }>
type Checked = Extract<CoreMessage, { type: "file.checked" }>
type Consumed = Extract<CoreMessage, { type: "launch.consumed" }>

let world: WireTestWorld | undefined

afterEach(async () => {
  await world?.stop()
  world = undefined
})

async function start() {
  world = await startWireWorld({ "README.md": "# Comet\n", "src/app.ts": "export {}\n" })
  return { world, client: await world.connect() }
}

describe("wire: remote folder browsing", () => {
  test("fs.list starts at home, marks Git repos, hides dot folders unless asked, and expands ~", async () => {
    const { world, client } = await start()
    const work = join(world.home, "work")
    mkdirSync(join(work, "beta", ".git"), { recursive: true })
    mkdirSync(join(work, "Alpha", "inner"), { recursive: true })
    mkdirSync(join(work, ".hidden"))
    writeFileSync(join(work, "notes.txt"), "not a folder")
    const list = (message: Record<string, unknown> = {}) => client.request<Entries>({ type: "fs.list", ...message })

    const home = await list()
    expect(home).toMatchObject({ type: "fs.entries", path: world.home, parent: dirname(world.home), home: world.home })
    expect(home.error).toBeUndefined()
    expect(home.entries).toContainEqual({ name: "work", path: work })
    expect((await list({ path: "~" })).path).toBe(world.home)

    const shown = await list({ path: "~/work" })
    expect(shown).toMatchObject({ path: work, parent: world.home, home: world.home })
    expect(shown.entries).toEqual([
      { name: "Alpha", path: join(work, "Alpha") },
      { name: "beta", path: join(work, "beta"), git: true },
    ])

    const hidden = await list({ path: work, includeHidden: true })
    expect(hidden.entries).toEqual([
      { name: ".hidden", path: join(work, ".hidden"), hidden: true },
      { name: "Alpha", path: join(work, "Alpha") },
      { name: "beta", path: join(work, "beta"), git: true },
    ])

    expect((await list({ path: "~/work/Alpha" })).entries).toEqual([{ name: "inner", path: join(work, "Alpha", "inner") }])
  })

  test("fs.list answers a missing folder with an error and keeps the connection", async () => {
    const { world, client } = await start()
    const missing = join(world.home, "gone")
    const reply = await client.request<Entries>({ type: "fs.list", path: missing })
    expect(reply).toMatchObject({ type: "fs.entries", path: missing, parent: world.home, home: world.home, entries: [] })
    expect(reply.error).toBeString()
    expect(reply.error).not.toBe("")
    expect(client.closed).toBe(false)
    expect((await client.request<Entries>({ type: "fs.list" })).path).toBe(world.home)
  })
})

describe("wire: file.check", () => {
  test("file.check finds files by project, absolute and home path, and refuses folders and missing files", async () => {
    const { world, client } = await start()
    writeFileSync(join(world.home, "notes.md"), "notes")
    const check = (path: string, project?: string) => client.request<Checked>({ type: "file.check", path, ...(project ? { project } : {}) })

    expect(await check("README.md", world.repoDir)).toEqual({ type: "file.checked", project: world.repoDir, path: "README.md", exists: true, reqId: expect.any(String) })
    expect((await check(join(world.repoDir, "src", "app.ts"))).exists).toBe(true)
    expect((await check("~/notes.md")).exists).toBe(true)
    expect((await check("gone.md", world.repoDir)).exists).toBe(false)
    expect((await check("src", world.repoDir)).exists).toBe(false)
    expect((await check(join(world.repoDir, "src"))).exists).toBe(false)
    expect((await check("README.md")).exists).toBe(false)
  })

  test("file.check answers false for a project folder that is gone, without an error", async () => {
    const { world, client } = await start()
    const gone = join(world.home, "removed-project")
    mkdirSync(gone)
    writeFileSync(join(gone, "README.md"), "x")
    rmSync(gone, { recursive: true })
    const reply = await client.request<Checked>({ type: "file.check", project: gone, path: "README.md" })
    expect(reply).toMatchObject({ type: "file.checked", project: gone, path: "README.md", exists: false })
    await Bun.sleep(50)
    expect(client.errors).toEqual([])
    expect(client.received.some((m) => m.type === "error")).toBe(false)
  })
})

describe("wire: launch.consume", () => {
  const launchFile = (world: WireTestWorld, id: string, text: string) => {
    const file = join(world.cometHome, "launch", `${id}.txt`)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
    return file
  }

  test("launch.consume reads the prompt once, trimmed, and deletes its file", async () => {
    const { world, client } = await start()
    const file = launchFile(world, "abc-123", "\n  fix the build  \n")
    const consume = () => client.request<Consumed>({ type: "launch.consume", id: "abc-123", dir: world.repoDir })

    expect(await consume()).toEqual({ type: "launch.consumed", dir: world.repoDir, prompt: "fix the build", reqId: expect.any(String) })
    expect(existsSync(file)).toBe(false)
    const again = await consume()
    expect(again).toMatchObject({ type: "launch.consumed", dir: world.repoDir })
    expect(again.prompt).toBeUndefined()
    expect(again.error).toBeUndefined()
  })

  test("launch.consume refuses a folder that is not there and leaves the prompt", async () => {
    const { world, client } = await start()
    const file = launchFile(world, "keep-me", "hello")
    const dir = join(world.home, "no-such-folder")
    const reply = await client.request<Consumed>({ type: "launch.consume", id: "keep-me", dir })
    expect(reply).toMatchObject({ type: "launch.consumed", dir, error: `Comet cannot open ${dir}: it is not a folder.` })
    expect(reply.prompt).toBeUndefined()
    expect(readFileSync(file, "utf8")).toBe("hello")
  })

  test("launch.consume ignores ids that leave the launch folder and leaves those files", async () => {
    const { world, client } = await start()
    const outside = join(world.cometHome, "secret.txt")
    writeFileSync(outside, "secret")
    const nested = launchFile(world, "sub/inner", "nested")
    const kept = launchFile(world, "valid-id", "kept")
    for (const id of ["../secret", "sub/inner", "..", "", "valid-id/../../secret", "valid-id.txt"]) {
      const reply = await client.request<Consumed>({ type: "launch.consume", id, dir: world.repoDir })
      expect(reply).toMatchObject({ type: "launch.consumed", dir: world.repoDir })
      expect(reply.prompt).toBeUndefined()
      expect(reply.error).toBeUndefined()
    }
    expect(readFileSync(outside, "utf8")).toBe("secret")
    expect(readFileSync(nested, "utf8")).toBe("nested")
    expect(readFileSync(kept, "utf8")).toBe("kept")
  })
})
