import { beforeEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { captureRestoreBackup, restoreCheckpoint } from "./engine/git/checkpoints"
import { startCore } from "./server"
import { gitRepo, tempFolder, useTempHome } from "./test-support"

beforeEach(() => useTempHome())

// The core under test may run in this process, so the CLI must run without blocking it.
async function cometAsync(env: Record<string, string>, ...args: string[]) {
  const run = Bun.spawn([process.execPath, join(import.meta.dir, "cli.ts"), ...args], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited])
  return { out: `${stdout}${stderr}`.trim(), code }
}

const socketPath = () => `/tmp/cs-${process.pid}-${crypto.randomUUID().slice(0, 8)}.sock`

function comet(cwd: string, ...args: string[]) {
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), ...args], { cwd, env: { ...process.env, PWD: cwd }, stdout: "pipe", stderr: "pipe" })
  return { out: `${run.stdout}${run.stderr}`.trim(), code: run.exitCode }
}

test("installs a plugin, turns it on in the project it runs in, lists it and removes it", () => {
  const source = join(tempFolder("source"), "demo")
  mkdirSync(source)
  writeFileSync(join(source, "package.json"), JSON.stringify({ name: "comet-plugin-demo", version: "1.0.0", comet: { name: "demo", title: "Demo", api: "^0.2.0" } }))
  writeFileSync(join(source, "index.tsx"), "export default 1\n")
  const project = tempFolder("project")

  expect(comet(project, "plugin", "add", source)).toEqual({ out: "Installed demo 1.0.0.\nTurn it on with `comet plugin on demo`.", code: 0 })
  expect(comet(project, "plugin", "on", "demo").out).toBe(`demo is on in ${project}.`)
  expect(JSON.parse(readFileSync(join(process.env.COMET_HOME!, "plugins.json"), "utf8")).projects).toEqual({ [project]: ["demo"] })
  expect(comet(project, "plugin", "list").out).toBe(`demo (Demo) 1.0.0\n  installed from ${realpathSync(source)}, on in ${project}`)
  expect(comet(project, "plugin", "remove", "demo")).toEqual({ out: "Removed demo.", code: 0 })
  expect(comet(project, "plugin", "remove", "demo").code).toBe(1)
  expect(comet(project, "plugin", "on").out).toStartWith("Name the plugin to turn on.")
}, 60_000)

test("asks for nothing without a terminal, and lists and sets a plugin's settings", () => {
  const source = join(tempFolder("source"), "prs")
  mkdirSync(source)
  const settings = [
    { key: "repo", title: "Repository", type: "string", required: true, description: "owner/name on GitHub." },
    { key: "drafts", title: "Show drafts", type: "boolean", default: false },
  ]
  writeFileSync(join(source, "package.json"), JSON.stringify({ name: "comet-plugin-prs", version: "1.0.0", comet: { name: "prs", api: "^0.2.0", settings } }))
  writeFileSync(join(source, "index.tsx"), "export default 1\n")
  const project = tempFolder("project")

  expect(comet(project, "plugin", "add", source).out).toBe("Installed prs 1.0.0.\nSet its settings with `comet plugin set prs`.\nTurn it on with `comet plugin on prs`.")
  expect(comet(project, "plugin", "list").out).toContain("needs setup: Repository. Run `comet plugin set prs`.")
  expect(comet(project, "plugin", "set", "prs").out).toBe('repo  Repository (required): not set\n  owner/name on GitHub.\ndrafts  Show drafts: no')
  expect(comet(project, "plugin", "set", "prs", "repo", "chatwoot/chatwoot").out).toBe("Saved Repository for prs.")
  expect(comet(project, "plugin", "set", "prs", "drafts", "yes").out).toBe("Saved Show drafts for prs.")
  expect(comet(project, "plugin", "set", "prs", "drafts", "maybe")).toEqual({ out: "Show drafts is a switch: answer yes or no.", code: 1 })
  expect(comet(project, "plugin", "set", "prs").out).toBe('repo  Repository (required): "chatwoot/chatwoot"\n  owner/name on GitHub.\ndrafts  Show drafts: yes')
  expect(comet(project, "plugin", "list").out).not.toContain("needs setup")
  comet(project, "plugin", "set", "prs", "drafts")
  expect(comet(project, "plugin", "set", "prs").out).toEndWith("Show drafts: no")
}, 60_000)

test("names plugins by package too, explains what went wrong, and keeps settings unless told to purge", () => {
  const source = join(tempFolder("source"), "prs")
  mkdirSync(source)
  const settings = [{ key: "repo", title: "Repository", type: "string" }]
  writeFileSync(join(source, "package.json"), JSON.stringify({ name: "comet-plugin-prs", version: "1.0.0", comet: { name: "prs", api: "^0.2.0", settings } }))
  writeFileSync(join(source, "index.tsx"), "export default 1\n")
  const project = tempFolder("project")

  comet(project, "plugin", "add", source)
  expect(comet(project, "plugin", "add", source)).toEqual({ out: `prs is installed from ${source} already. Run \`comet plugin update prs\` for a newer version.`, code: 1 })
  expect(comet(project, "plugin", "update", "comet-plugin-prs").out).toBe("prs is up to date at 1.0.0.")
  expect(comet(project, "plugin", "on", "comet-plugin-prs").out).toBe(`prs is on in ${project}.`)
  expect(comet(project, "plugin", "update", "nope").out).toBe("No plugin named nope is installed. There are: prs (comet-plugin-prs).")
  const forced = comet(project, "plugin", "remove", "prs", "--force")
  expect([forced.out.split("\n")[0], forced.code]).toEqual(["remove takes no --force.", 1])

  comet(project, "plugin", "set", "prs", "repo", "chatwoot/chatwoot")
  const settingsFile = join(process.env.COMET_HOME!, "plugin-settings", "prs.json")
  expect(comet(project, "plugin", "remove", "prs").out).toBe(`Removed prs. Its settings stay in ${settingsFile}, for a reinstall. Remove them too with \`comet plugin remove prs --purge\`.`)
  expect(existsSync(settingsFile)).toBe(true)
  comet(project, "plugin", "add", source)
  expect(comet(project, "plugin", "set", "prs").out).toContain('"chatwoot/chatwoot"')
  expect(comet(project, "plugin", "remove", "comet-plugin-prs", "--purge").out).toBe("Removed prs.")
  expect(existsSync(settingsFile)).toBe(false)
}, 60_000)

test("lists pre-restore backups and undoes a restore from one", async () => {
  const repo = gitRepo({ "tracked.txt": "base\n" })
  const base = repo.git("rev-parse", "HEAD")
  expect(comet(repo.dir, "restore", "list", "--project", repo.dir).out).toBe("No pre-restore backups found.")

  repo.write("tracked.txt", "hand edit\n")
  repo.write("notes.md", "keep me\n")
  const backup = (await captureRestoreBackup(repo.dir))!
  await restoreCheckpoint(repo.dir, base)
  expect(existsSync(join(repo.dir, "notes.md"))).toBe(false)

  const listed = comet(tempFolder("elsewhere"), "restore", "list", "--project", repo.dir)
  expect(listed.code).toBe(0)
  expect(listed.out).toStartWith(`${backup.slice(0, 8)}  refs/comet/`)
  expect(comet(repo.dir, "restore", "undo", "--force").code).toBe(1)

  expect(comet(tempFolder("elsewhere"), "restore", "undo", backup.slice(0, 8), "--project", repo.dir)).toEqual({ out: `Restored files from pre-restore backup ${backup.slice(0, 8)} in ${repo.dir}.`, code: 0 })
  expect(readFileSync(join(repo.dir, "tracked.txt"), "utf8")).toBe("hand edit\n")
  expect(readFileSync(join(repo.dir, "notes.md"), "utf8")).toBe("keep me\n")
}, 60_000)

test("reports a running core's status and stops it, and says when none runs", async () => {
  const socket = socketPath(), env = { COMET_SOCKET: socket }
  const core = startCore({ unix: socket })
  try {
    const status = await cometAsync(env, "core", "status", "--json")
    expect(status.code).toBe(0)
    expect(JSON.parse(status.out)).toEqual({ running: true, socket, pid: process.pid, version: expect.any(String), startedAt: expect.any(Number), activeTurns: 0, clients: 0, draining: false })
    expect(await cometAsync(env, "core", "status")).toEqual({ out: expect.stringMatching(new RegExp(`^Running \\(pid ${process.pid}, v[^,]+, 0 active turns, 0 clients, socket ${socket}\\)$`)), code: 0 })
    expect(await cometAsync(env, "core", "stop")).toEqual({ out: "Stopped Comet core.", code: 0 })
    expect(existsSync(socket)).toBe(false)
    expect(await cometAsync(env, "core", "status", "--json")).toEqual({ out: '{"running":false}', code: 1 })
    expect(await cometAsync(env, "core", "status")).toEqual({ out: "Comet core is not running.", code: 1 })
    expect(await cometAsync(env, "core", "stop")).toEqual({ out: "Comet core is not running.", code: 0 })
    expect((await cometAsync(env, "core", "stop", "--force")).code).toBe(1)
  } finally {
    core.stop()
  }
}, 30_000)

// queryCoreStatus once left a 3-second timer running after the status came back, which held the command open.
test("core status exits as soon as it has the status", async () => {
  const socket = socketPath()
  const core = startCore({ unix: socket })
  try {
    const began = performance.now()
    const status = await cometAsync({ COMET_SOCKET: socket }, "core", "status", "--json")
    const took = performance.now() - began
    expect(status.code).toBe(0)
    expect(JSON.parse(status.out)).toMatchObject({ running: true, socket })
    expect(took).toBeLessThan(1_500)
  } finally {
    core.stop()
  }
}, 15_000)

test("starts a standalone core that outlives the command, and restarts an idle one", async () => {
  const socket = socketPath(), env = { COMET_SOCKET: socket, HOME: tempFolder("user") }
  try {
    const started = await cometAsync(env, "core", "start")
    expect(started.out).toMatch(/^Running \(pid \d+, /)
    const pid = JSON.parse((await cometAsync(env, "core", "status", "--json")).out).pid
    expect(pid).not.toBe(process.pid)
    const restarted = await cometAsync(env, "core", "restart")
    expect(restarted.code).toBe(0)
    expect(JSON.parse((await cometAsync(env, "core", "status", "--json")).out).pid).not.toBe(pid)
  } finally {
    await cometAsync(env, "core", "stop")
  }
  expect(existsSync(socket)).toBe(false)
}, 60_000)
