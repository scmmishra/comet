import { afterEach, expect, test } from "bun:test"
import type { CommandInfo } from "@comet/protocol"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { CommandsByFolder } from "./commands"
import { Terminals } from "../terminal/terminals"
import { projectDataPath } from "../../platform/data-files"
import { gitRepo, tempFolder, until, useTempHome } from "../../test-support"

useTempHome()
const root = tempFolder("projects")
const opened: Terminals[] = []
const terminals = () => { const t = new Terminals({ output: () => {}, exit: () => {} }); opened.push(t); return t }
afterEach(() => { for (const t of opened.splice(0)) t.closeAll() })

const project = () => {
  const dir = mkdtempSync(join(root, "project-"))
  let latest: readonly CommandInfo[] = []
  const commands = new CommandsByFolder((_, list) => (latest = list), terminals()).of(dir)
  return { dir, commands, run: (name: string) => latest.find((command) => command.name === name)?.run, ids: () => commands.list().map((command) => command.id) }
}

const shape = (list: readonly CommandInfo[]) => list.map(({ name, command, group }) => ({ name, command, group }))

const writesPid = (file: string) => `echo $$ > "${file}"; sleep 30`

const pidIn = async (file: string) => {
  await until(() => existsSync(file) && readFileSync(file, "utf8").trim() !== "")
  return Number(readFileSync(file, "utf8").trim())
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test("refuses an edit of a command that is gone since, and keeps the list as it is", () => {
  const { commands } = project()
  commands.save("Dev", [{ name: "Web", command: "bin/rails s" }, { name: "Worker", command: "bundle exec sidekiq" }], [])
  const [web, worker] = commands.list(), edit = () => commands.save("Web", [{ id: web!.id, name: "", command: "bin/dev" }], [web!.id, worker!.id])
  for (const gone of [worker!, web!]) {
    commands.remove([gone.id])
    const left = commands.list()
    expect(edit).toThrow("deleted or changed")
    expect(commands.list()).toEqual(left)
  }
})

test("saves one process as a plain command, and loads it in a new core", () => {
  const { dir, commands } = project()
  commands.save(" Dev ", [{ name: "", command: " bun run dev " }], [])
  const [dev] = commands.list()
  commands.save("Dev server", [{ id: dev!.id, name: "", command: "bun run dev" }], [dev!.id])
  expect(new CommandsByFolder(() => {}, terminals()).of(dir).list()).toEqual([{ id: dev!.id, name: "Dev server", command: "bun run dev", run: { state: "idle" }, terminal: expect.any(String) }])
})

test("saves several processes as a group, in the place of what they replace, keeping the replaced id", () => {
  const { commands } = project()
  commands.save("Before", [{ name: "", command: "true" }], [])
  commands.save("Web", [{ name: "", command: "bin/rails s" }], [])
  commands.save("After", [{ name: "", command: "true" }], [])
  const web = commands.list()[1]!
  commands.save(
    "Dev",
    [
      { id: web.id, name: "Web", command: "bin/rails s" },
      { name: "Worker", command: "bundle exec sidekiq" },
    ],
    [web.id],
  )
  expect(shape(commands.list())).toEqual([
    { name: "Before", command: "true", group: undefined },
    { name: "Web", command: "bin/rails s", group: "Dev" },
    { name: "Worker", command: "bundle exec sidekiq", group: "Dev" },
    { name: "After", command: "true", group: undefined },
  ])
  expect(commands.list()[1]!.id).toBe(web.id)
})

test("keeps an edited first command first", () => {
  const { commands } = project()
  commands.save("Web", [{ name: "", command: "bin/rails s" }], [])
  commands.save("Worker", [{ name: "", command: "bundle exec sidekiq" }], [])
  const web = commands.list()[0]!
  commands.save("Web server", [{ id: web.id, name: "", command: "bin/rails s" }], [web.id])
  expect(commands.list().map((command) => command.name)).toEqual(["Web server", "Worker"])
})

test("gives a process a new id when it replaces no command of that id", () => {
  const { commands } = project()
  commands.save("Web", [{ name: "", command: "bin/rails s" }], [])
  const [web] = commands.list()
  commands.save("Copy", [{ id: web!.id, name: "", command: "bin/rails s" }], [])
  const ids = commands.list().map((command) => command.id)
  expect(ids).toHaveLength(2)
  expect(ids[1]).not.toBe(web!.id)
})

test("skips a saved command that is broken, and keeps the rest", () => {
  const { dir } = project()
  const path = projectDataPath("commands", dir)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify([null, "ls", { id: 1, name: "Bad", command: "ls" }, { id: "dev", name: "Dev", command: "bun run dev" }]))
  expect(new CommandsByFolder(() => {}, terminals()).of(dir).list()).toEqual([{ id: "dev", name: "Dev", command: "bun run dev", run: { state: "idle" }, terminal: expect.any(String) }])
})

test("refuses a draft with no name, an empty command or two processes with one name", () => {
  const { commands } = project()
  expect(() => commands.save(" ", [{ name: "", command: "ls" }], [])).toThrow()
  expect(() => commands.save("List", [{ name: "", command: "" }], [])).toThrow()
  expect(() => commands.save("Dev", [{ name: "", command: "a" }, { name: "Web", command: "b" }], [])).toThrow()
  expect(() => commands.save("Dev", [{ name: "Web", command: "a" }, { name: "Web", command: "b" }], [])).toThrow()
  expect(() => commands.save(" ", [{ name: "Web", command: "a" }, { name: "Worker", command: "b" }], [])).toThrow()
  expect(() => commands.save("Dev", [], [])).toThrow()
  expect(commands.list()).toEqual([])
})

test("reports a run that exits, and one that fails with its code", async () => {
  const { commands, run, ids } = project()
  commands.save("Ok", [{ name: "", command: "true" }], [])
  commands.save("Bad", [{ name: "", command: "exit 3" }], [])
  commands.run(ids())
  expect(run("Ok")).toEqual({ state: "running" })
  await until(() => run("Ok")?.state === "exited" && run("Bad")?.state === "failed")
  expect(run("Ok")).toEqual({ state: "exited" })
  expect(run("Bad")).toEqual({ state: "failed", code: 3 })
})

test("reports a run that a signal ends as failed, with the signal's code", async () => {
  const { commands, run, ids } = project()
  commands.save("Killed", [{ name: "", command: "kill -TERM $$" }], [])
  commands.run(ids())
  await until(() => run("Killed")?.state !== "running")
  expect(run("Killed")).toEqual({ state: "failed", code: 143 })
})

test("reports a run whose shell cannot start as failed", async () => {
  const { commands, run, ids } = project()
  const shell = process.env.SHELL
  process.env.SHELL = join(root, "no-such-shell")
  try {
    commands.save("Dev", [{ name: "", command: "bun run dev" }], [])
    commands.run(ids())
  } finally {
    process.env.SHELL = shell
  }
  await until(() => run("Dev")?.state !== "running")
  expect(run("Dev")).toEqual({ state: "failed", code: 127 })
})

const withShell = (shell: string, env: Record<string, string>, start: () => void) => {
  const saved = { ...process.env }
  Object.assign(process.env, { SHELL: shell, ...env })
  try { start() } finally { for (const name of ["SHELL", ...Object.keys(env)]) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name] }
}

test.skipIf(!existsSync("/bin/zsh"))("finds a tool that .zshrc puts on PATH", async () => {
  const { dir, commands, run, ids } = project()
  const tools = tempFolder("tools"), zdotdir = tempFolder("zdotdir")
  writeFileSync(join(tools, "only-in-zshrc"), `#!/bin/sh\ntouch "${join(dir, "ran")}"\n`, { mode: 0o755 })
  writeFileSync(join(zdotdir, ".zshrc"), `export PATH="${tools}:$PATH"\n`)
  withShell("/bin/zsh", { ZDOTDIR: zdotdir }, () => {
    commands.save("Tool", [{ name: "", command: "only-in-zshrc" }], [])
    commands.run(ids())
  })
  await until(() => run("Tool")?.state !== "running")
  expect(run("Tool")).toEqual({ state: "exited" })
  expect(existsSync(join(dir, "ran"))).toBe(true)
})

test.each(["/bin/zsh", "/bin/bash"].filter((shell) => existsSync(shell)))("%s: Stop ends the running program and the rest of the command", async (shell) => {
  const { dir, commands, ids } = project()
  const file = join(dir, "program.pid"), after = join(dir, "after")
  withShell(shell, {}, () => {
    commands.save("Server", [{ name: "", command: `/bin/sh -c 'echo $$ > "${file}"; exec sleep 30'; touch "${after}"` }], [])
    commands.run(ids())
  })
  const pid = await pidIn(file)
  commands.stop(ids())
  await until(() => !alive(pid))
  await Bun.sleep(300)
  expect(existsSync(after)).toBe(false)
})

test("ignores a run of a command that is gone, and a stop of one that is not running", () => {
  const { commands, run, ids } = project()
  commands.save("Dev", [{ name: "", command: "bun run dev" }], [])
  commands.run(["gone"])
  commands.stop(ids())
  expect(run("Dev")).toEqual({ state: "idle" })
})

test("keeps running a command an edit keeps, and stops one an edit drops", async () => {
  const { dir, commands, run } = project()
  const keepFile = join(dir, "keep.pid")
  const dropFile = join(dir, "drop.pid")
  commands.save("Keep", [{ name: "", command: writesPid(keepFile) }], [])
  commands.save("Drop", [{ name: "", command: writesPid(dropFile) }], [])
  const [keep, drop] = commands.list()
  commands.run([keep!.id, drop!.id])
  const [keepPid, dropPid] = [await pidIn(keepFile), await pidIn(dropFile)]
  commands.save("Kept", [{ id: keep!.id, name: "", command: writesPid(keepFile) }], [keep!.id])
  commands.save("New", [{ name: "", command: "true" }], [drop!.id])
  expect(run("Kept")).toEqual({ state: "running" })
  await until(() => !alive(dropPid))
  expect(alive(keepPid)).toBe(true)
  commands.stop([keep!.id])
  expect(run("Kept")).toEqual({ state: "idle" })
  await until(() => !alive(keepPid))
})

test("runs in the project's folder and stops the processes a command starts", async () => {
  const { dir, commands, run, ids } = project()
  const marker = join(dir, "child-alive")
  commands.save("Server", [{ name: "", command: `pwd > "$COMET_SPACE_ROOT/where"; (sleep 0.3; touch "${marker}") & wait` }], [])
  commands.run(ids())
  await until(() => existsSync(join(dir, "where")))
  expect(await Bun.file(join(dir, "where")).text()).toContain(dir.split("/").pop()!)
  commands.stop(ids())
  expect(run("Server")).toEqual({ state: "idle" })
  await Bun.sleep(1500)
  expect(existsSync(marker)).toBe(false)
  expect(run("Server")).toEqual({ state: "idle" })
})

test("runs and stops a group's commands together, and removing them stops them", () => {
  const { commands, run } = project()
  commands.save(
    "Dev",
    [
      { name: "Web", command: "sleep 30" },
      { name: "Worker", command: "sleep 30" },
    ],
    [],
  )
  commands.save("Solo", [{ name: "", command: "sleep 30" }], [])
  const dev = commands.list().filter((command) => command.group === "Dev").map((command) => command.id)
  commands.run(dev)
  expect([run("Web"), run("Worker"), run("Solo")]).toEqual([{ state: "running" }, { state: "running" }, { state: "idle" }])
  commands.stop(dev)
  expect([run("Web"), run("Worker")]).toEqual([{ state: "idle" }, { state: "idle" }])
  commands.run(dev)
  commands.remove(dev)
  expect(commands.list().map((command) => command.name)).toEqual(["Solo"])
  expect(run("Web")).toBeUndefined()
})

test("shares a checkout's saved commands with its worktrees, and runs each in its own folder", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const [checkout, worktree] = [realpathSync(repo.dir), join(realpathSync(tempFolder("worktree")), "side")]
  repo.git("worktree", "add", "-q", "-b", "side", worktree)
  const latest = new Map<string, readonly CommandInfo[]>()
  const folders = new CommandsByFolder((dir, list) => latest.set(dir, list), terminals())
  const [main, side] = [folders.of(checkout), folders.of(worktree)]
  main.save("Where", [{ name: "", command: `pwd > "$COMET_SPACE_ROOT/where"; sleep 30` }], [])
  expect(shape(latest.get(worktree) ?? [])).toEqual([{ name: "Where", command: expect.any(String), group: undefined }])
  const [where] = side.list()
  side.run([where!.id])
  await until(() => existsSync(join(worktree, "where")))
  expect((await Bun.file(join(worktree, "where")).text()).trim()).toBe(worktree)
  expect(main.list()[0]!.run).toEqual({ state: "idle" })
  expect(side.list()[0]!.run).toEqual({ state: "running" })
  main.run([where!.id])
  folders.stopInside(worktree)
  expect(side.list()[0]!.run).toEqual({ state: "idle" })
  expect(main.list()[0]!.run).toEqual({ state: "running" })
  side.save("Dev", [{ name: "", command: "bun run dev" }], [])
  side.remove([where!.id])
  expect(shape(latest.get(checkout) ?? [])).toEqual([{ name: "Dev", command: "bun run dev", group: undefined }])
  expect(main.list().map((command) => command.run)).toEqual([{ state: "idle" }])
  expect(existsSync(projectDataPath("commands", worktree))).toBe(false)
  expect(shape(new CommandsByFolder(() => {}, terminals()).of(worktree).list())).toEqual([{ name: "Dev", command: "bun run dev", group: undefined }])
})

test("a stopped run that a new run replaced does not report over it", async () => {
  const { commands, run, ids } = project()
  commands.save("Slow", [{ name: "", command: "trap 'sleep 0.3; exit 5' TERM; sleep 30 & wait" }], [])
  commands.run(ids())
  await Bun.sleep(200)
  commands.stop(ids())
  commands.run(ids())
  await Bun.sleep(800)
  expect(run("Slow")).toEqual({ state: "running" })
  commands.stop(ids())
})
