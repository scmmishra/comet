import { afterEach, describe, expect, test } from "bun:test"
import type { CoreMessage, CoreReady, TabInfo } from "@comet/protocol"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { ReferenceWireClient } from "./client"
import { CORE_COMMAND, NO_PUSH, NO_RELEASES } from "./core-command"

const FAKE_CODEX_SCRIPT = resolve(import.meta.dir, "fakes", "codex.ts")
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")
const LAUNCH_ID = "iso-launch-1"

type Entries = Extract<CoreMessage, { type: "fs.entries" }>
type Asset = Extract<CoreMessage, { type: "asset" }>
type FileReply = Extract<CoreMessage, { type: "file" }>
type Consumed = Extract<CoreMessage, { type: "launch.consumed" }>
type History = Extract<CoreMessage, { type: "session.history" }>

interface IsolatedCore {
  readonly root: string
  readonly socketRoot: string
  readonly home: string
  readonly cometHome: string
  readonly project: string
  readonly socket: string
  readonly child: ReturnType<typeof Bun.spawn>
  readonly clients: ReferenceWireClient[]
}

let core: IsolatedCore | undefined

afterEach(async () => {
  if (!core) return
  for (const client of core.clients) client.close()
  if (core.child.exitCode === null && core.child.signalCode === null) {
    core.child.kill("SIGTERM")
    const exited = await Promise.race([core.child.exited.then(() => true), Bun.sleep(2000).then(() => false)])
    if (!exited) core.child.kill("SIGKILL")
  }
  rmSync(core.root, { recursive: true, force: true })
  rmSync(core.socketRoot, { recursive: true, force: true })
  core = undefined
})

function inheritedEnv(): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("COMET_") || k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_")) continue
    out[k] = v
  }
  return out
}

function git(cwd: string, ...args: string[]) {
  const out = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (out.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(out.stderr)}`)
}

async function startIsolatedCore(): Promise<IsolatedCore> {
  const root = mkdtempSync(join(tmpdir(), "comet-iso-"))
  const home = join(root, "home")
  const cometHome = join(home, ".comet-iso")
  const binDir = join(root, "bin")
  const project = join(home, "work", "proj")
  mkdirSync(binDir, { recursive: true })
  mkdirSync(join(cometHome, "launch"), { recursive: true })
  mkdirSync(project, { recursive: true })

  writeFileSync(join(project, "README.md"), "# Isolated\n")
  writeFileSync(join(project, "icon.png"), PNG)
  git(project, "init", "-q", "-b", "main")
  git(project, "config", "user.email", "comet@example.com")
  git(project, "config", "user.name", "Comet")
  git(project, "add", ".")
  git(project, "commit", "-q", "-m", "init")

  writeFileSync(join(home, "shot.png"), PNG)
  writeFileSync(join(cometHome, "launch", `${LAUNCH_ID}.txt`), "  ship it from the other user  \n")

  const codexShim = join(binDir, "codex")
  writeFileSync(codexShim, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CODEX_SCRIPT}" "$@"\n`)
  chmodSync(codexShim, 0o755)

  // macOS caps a socket path at 103 bytes, so the socket lives under a short /tmp folder.
  const socketRoot = `/tmp/ciso-${randomBytes(4).toString("hex")}`
  const socket = join(socketRoot, "run", "core.sock")
  const child = Bun.spawn([...CORE_COMMAND], {
    env: {
      ...inheritedEnv(),
      HOME: home,
      COMET_HOME: cometHome,
      COMET_SOCKET: socket,
      COMET_RELEASE_URL: NO_RELEASES,
      COMET_PUSH_URL: NO_PUSH,
      COMET_SOCKET_MODE: "0660",
      COMET_CODEX: codexShim,
      COMET_CLAUDE: join(binDir, "missing-claude"),
      COMET_ANTIGRAVITY: join(binDir, "missing-agy"),
      SHELL: "/bin/sh",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })

  let stderrText = ""
  void new Response(child.stderr).text().then((text) => (stderrText = text)).catch(() => undefined)
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let line = ""
  const deadline = Date.now() + 8000
  while (!line.includes("\n")) {
    if (Date.now() > deadline) {
      child.kill()
      throw new Error(`Timed out waiting for core ready line (stderr: ${stderrText})`)
    }
    const { done, value } = await reader.read()
    if (done) throw new Error(`Core exited before printing ready line (stderr: ${stderrText})`)
    line += decoder.decode(value, { stream: true })
  }
  void reader.cancel().catch(() => undefined)
  const ready = JSON.parse(line.split("\n")[0]!) as CoreReady
  expect(ready.socket).toBe(socket)

  return { root, socketRoot, home, cometHome, project, socket, child, clients: [] }
}

async function connect(c: IsolatedCore) {
  const client = await ReferenceWireClient.connect(c.socket)
  c.clients.push(client)
  return client
}

const tab: Omit<TabInfo, "project"> = { id: "t1", title: "New session", terminals: [], agent: "codex", model: "default", permissionMode: "default" }

describe("wire: a core in an isolated home serves a second user", () => {
  test("the core answers from its own home, keeps a turn across clients, and stops cleanly", async () => {
    const c = (core = await startIsolatedCore())
    expect(c.home).not.toBe(homedir())

    expect(statSync(c.socket).mode & 0o777).toBe(0o660)

    const first = await connect(c)
    expect(first.welcome!.home).toBe(c.home)
    expect(first.welcome!.home).not.toBe(process.env.HOME)
    expect(first.welcome!.hostname).toBeString()
    expect(first.welcome!.hostname.length).toBeGreaterThan(0)
    expect(first.welcome!.uid).toBeNumber()

    const listing = await first.request<Entries>({ type: "fs.list" })
    expect(listing.path).toBe(c.home)
    expect(listing.home).toBe(c.home)
    expect(listing.entries).toContainEqual({ name: "work", path: join(c.home, "work") })

    const icon = await first.request<Asset>({ type: "asset.get", key: "icon", kind: "project-icon", project: c.project, path: "icon.png" })
    expect(icon).toMatchObject({ type: "asset", key: "icon", mediaType: "image/png", data: PNG.toString("base64") })
    const shot = await first.request<Asset>({ type: "asset.get", key: "shot", kind: "image", path: "~/shot.png" })
    expect(shot).toMatchObject({ type: "asset", key: "shot", mediaType: "image/png", data: PNG.toString("base64") })

    const read = await first.request<FileReply>({ type: "file.read", project: c.project, path: "icon.png" })
    expect(read.file).toMatchObject({ image: true, mediaType: "image/png", data: PNG.toString("base64") })
    expect(read.file.stamp).toBeString()
    const reread = await first.request<FileReply>({ type: "file.read", project: c.project, path: "icon.png", stamp: read.file.stamp! })
    expect(reread.file.unchanged).toBe(true)
    expect(reread.file.data).toBeUndefined()

    const consumed = await first.request<Consumed>({ type: "launch.consume", id: LAUNCH_ID, dir: c.project })
    expect(consumed).toMatchObject({ type: "launch.consumed", dir: c.project, prompt: "ship it from the other user" })
    expect(readdirSync(join(c.cometHome, "launch"))).toEqual([])

    await first.waitFor(() => first.settings !== undefined, 8000, "settings")
    first.send({ type: "tabs.save", tabs: [{ ...tab, project: c.project }], active: "t1" })
    first.send({ type: "session.send", tabId: "t1", text: "[slow]" })
    await first.waitFor(() => first.tab("t1").items.some((i) => i.type === "text" && i.text.includes("Working...")), 8000, "slow turn streams")
    await first.waitFor(() => first.coreStatus?.activeTurns === 1, 8000, "one active turn")
    first.close()
    await first.waitFor(() => first.closed, 5000, "first client closed")

    const second = await connect(c)
    await second.waitFor(() => second.coreStatus?.activeTurns === 1, 8000, "second client sees the turn")
    expect(second.coreStatus).toMatchObject({ clients: 1, draining: false })
    await second.waitFor(() => second.tabs.some((t) => t.id === "t1"), 8000, "second client gets the tab")
    const history = await second.waitFor(() => second.received.find((m): m is History => m.type === "session.history" && m.tabId === "t1"), 8000, "history")
    expect(history.items.some((i) => i.type === "user" && i.text === "[slow]")).toBe(true)
    await second.waitFor(() => second.tab("t1").busy, 8000, "in-flight turn is busy")
    await second.waitFor(() => second.tab("t1").items.some((i) => i.type === "text" && i.text.includes("Working...")), 8000, "in-flight text")

    second.send({ type: "session.interrupt", tabId: "t1" })
    await second.waitFor(() => !second.tab("t1").busy && second.coreStatus?.activeTurns === 0, 8000, "turn interrupted")

    second.send({ type: "core.stop", whenIdle: true })
    const exited = await Promise.race([c.child.exited.then(() => true), Bun.sleep(5000).then(() => false)])
    expect(exited).toBe(true)
    expect(await c.child.exited).toBe(0)
    expect(existsSync(c.socket)).toBe(false)
    expect(existsSync(`${c.socket}.json`)).toBe(false)
  }, 30_000)
})
