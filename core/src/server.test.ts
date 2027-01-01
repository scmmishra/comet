import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createConnection } from "node:net"
import { homedir, tmpdir } from "node:os"
import { basename, join, relative, resolve } from "node:path"
import { decodePtyFrame, encodePtyInput, encodePtyTaken, MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, type ClientMessage, type CoreMessage, type ProjectPart, type ProjectParts, type PtyFrame, type RemoteServerMessage } from "@comet/protocol"
import * as windowState from "./desktop/state"
import * as codexRuntime from "./drivers/codex/runtime"
import * as checkpoints from "./engine/git/checkpoints"
import { Layouts } from "./plugins/layouts"
import { deriveConfirmCode, DeviceStore, generateDeviceKeypair, signPairChallenge } from "./platform/remote/auth"
import { startCore, type CoreOptions, type CoreServer } from "./server"
import { gitRepo, tempFolder, until } from "./test-support"

beforeEach(() => (process.env.COMET_HOME = mkdtempSync(join(tmpdir(), "comet-home-"))))

let core: CoreServer | undefined
afterEach(() => {
  core?.stop()
  rmSync(process.env.COMET_HOME!, { recursive: true, force: true })
})

// A socket path must stay under macOS's 103 bytes, which a test temp folder can pass.
const socketPath = () => `/tmp/cs-${process.pid}-${crypto.randomUUID().slice(0, 8)}.sock`
const begin = (options: Partial<CoreOptions> = {}) => startCore({ unix: socketPath(), ...options })
const wsUrl = (server: CoreServer) => `ws+unix://${server.socket}`

const HELLO = JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, minProtocol: MIN_PROTOCOL_VERSION, appVersion: "test" })

async function connect(join = false) {
  if (!join || !core) core = begin()
  const ws = new WebSocket(wsUrl(core))
  ws.binaryType = "arraybuffer"
  const messages: CoreMessage[] = []
  const binary: PtyFrame[] = []
  ws.onmessage = (event) => {
    if (event.data instanceof ArrayBuffer) binary.push(decodePtyFrame(new Uint8Array(event.data)))
    else if (event.data instanceof Uint8Array) binary.push(decodePtyFrame(event.data))
    else messages.push(JSON.parse(String(event.data)))
  }
  let closed = false
  ws.onclose = () => (closed = true)
  await new Promise((resolve) => (ws.onopen = resolve))
  ws.send(HELLO)
  const next = <T extends CoreMessage["type"]>(type: T) =>
    new Promise<Extract<CoreMessage, { type: T }>>((resolve) => {
      const take = () => {
        const index = messages.findIndex((message) => message.type === type)
        if (index < 0) return setTimeout(take, 5)
        resolve(messages.splice(index, 1)[0] as Extract<CoreMessage, { type: T }>)
      }
      take()
    })
  return {
    ws,
    next,
    messages,
    binary,
    send: (message: ClientMessage) => ws.send(JSON.stringify(message)),
    sendBinary: (frame: Uint8Array) => ws.send(Buffer.from(frame)),
    close: () => ws.close(),
    closed: () => closed,
  }
}

// A client frame must be masked. A zero mask leaves the bytes as they are.
const maskedText = (text: string) => {
  const body = Buffer.from(text)
  if (body.length >= 126) throw new Error("maskedText writes short frames only")
  return Buffer.concat([Buffer.from([0x81, 0x80 | body.length, 0, 0, 0, 0]), body])
}

const tab = (project: string) => ({ id: "t1", title: "New session", project, terminals: [], agent: "claude" as const, model: "default", permissionMode: "default" as const })

test("greets a client with the settings, the saved tabs and the recent folders", async () => {
  const client = await connect()
  expect(await client.next("settings")).toMatchObject({ settings: { appearance: { theme: "dark" } } })
  expect(await client.next("tabs")).toMatchObject({ tabs: [] })
  expect(await client.next("recent")).toEqual({ type: "recent", projects: [] })
  client.close()
})

async function handshake(options: Partial<CoreOptions>, ...frames: (string | Uint8Array)[]) {
  core = begin(options)
  const ws = new WebSocket(wsUrl(core))
  const messages: CoreMessage[] = []
  let code: number | undefined
  ws.onmessage = (event) => void messages.push(JSON.parse(String(event.data)))
  ws.onclose = (event) => (code = event.code)
  await new Promise((resolve) => (ws.onopen = resolve))
  for (const frame of frames) ws.send(typeof frame === "string" ? frame : new Uint8Array(frame))
  return { ws, messages, code: () => code }
}

const hello = (minProtocol: number, protocol: number) => JSON.stringify({ type: "hello", protocol, minProtocol, appVersion: "test" })

test("refuses a first message that is not a hello, and handles nothing sent after it", async () => {
  const client = await handshake({}, JSON.stringify({ type: "agents.get" }), JSON.stringify({ type: "agents.get" }))
  await until(() => client.code() !== undefined)
  expect(client.code()).toBe(4001)
  expect(client.messages).toEqual([expect.objectContaining({ type: "welcome", ok: false })])
})

test("refuses a binary first frame", async () => {
  const client = await handshake({}, encodePtyInput("t1", new Uint8Array([1])))
  await until(() => client.code() !== undefined)
  expect(client.code()).toBe(4001)
  expect(client.messages).toEqual([expect.objectContaining({ type: "welcome", ok: false })])
})

test("answers a second hello with an error and keeps the connection", async () => {
  const client = await handshake({}, HELLO, HELLO)
  await until(() => client.messages.some((m) => m.type === "error"))
  expect(client.messages[0]).toMatchObject({ type: "welcome", ok: true })
  expect(client.code()).toBeUndefined()
  client.ws.close()
})

test.each([
  ["a core that needs a newer app", { protocolVersion: 2, minProtocolVersion: 2 }, hello(1, 1)],
  ["an app that needs a newer core", { protocolVersion: 1, minProtocolVersion: 1 }, hello(2, 2)],
])("refuses %s and names the versions", async (_, options, first) => {
  const client = await handshake(options, first)
  await until(() => client.code() !== undefined)
  expect(client.code()).toBe(4000)
  const [welcome] = client.messages
  expect(welcome).toMatchObject({ type: "welcome", ok: false })
  expect(welcome?.type === "welcome" && !welcome.ok && welcome.reason).toMatch(/v\d/)
})

test.each([
  [hello(2, 3), 2],
  [hello(1, 1), 1],
])("agrees on the highest protocol both speak for %s", async (first, protocol) => {
  const client = await handshake({ protocolVersion: 2, minProtocolVersion: 1 }, first)
  await until(() => client.messages.some((m) => m.type === "tabs"))
  const [welcome, settings] = client.messages
  expect(welcome).toMatchObject({ type: "welcome", ok: true, protocol, coreVersion: expect.any(String), home: expect.any(String), hostname: expect.any(String), instance: expect.any(String), features: expect.any(Array) })
  expect(settings?.type).toBe("settings")
  client.ws.close()
})

test("listens on a socket only its owner may open, unless COMET_SOCKET_MODE says otherwise", () => {
  core = begin()
  expect(statSync(core.socket).mode & 0o777).toBe(0o600)
  core.stop()
  process.env.COMET_SOCKET_MODE = "0660"
  try { core = begin() } finally { delete process.env.COMET_SOCKET_MODE }
  expect(statSync(core.socket).mode & 0o777).toBe(0o660)
})

test("takes a message over 16 MiB, and gives it back when it cannot go out", async () => {
  const client = await connect()
  const image = { mediaType: "image/png" as const, data: "A".repeat(6 * 1024 * 1024) }
  client.send({ type: "session.send", tabId: "t1", text: "look", images: [image, image, image], newWorktree: false })
  expect((await client.next("session.unsent")).images).toHaveLength(3)
  expect((await client.next("error")).message).toContain("12 MB together")
  client.close()
})

test("keeps every message for a client that does not read", async () => {
  core = begin()
  const socket = createConnection({ path: core.socket })
  const received: Buffer[] = []
  const bytes = () => received.reduce((sum, chunk) => sum + chunk.length, 0)
  socket.write("GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n")
  await new Promise((resolve) => socket.once("data", resolve))
  socket.write(maskedText(HELLO))
  socket.on("data", (chunk: Buffer) => void received.push(chunk))
  socket.pause()
  const font = "f".repeat(6 * 1024 * 1024)
  const other = new WebSocket(wsUrl(core))
  await new Promise((resolve) => (other.onopen = resolve))
  other.send(HELLO)
  let answered = 0
  other.onmessage = ({ data }) => void (answered += String(data).includes(font) ? 1 : 0)
  for (let sent = 0; sent < 8; sent++) other.send(JSON.stringify({ type: "settings.update", change: { appearance: { uiFont: font } } }))
  await until(() => answered >= 8)
  socket.resume()
  await until(() => bytes() > 8 * font.length)
  other.close()
  socket.destroy()
})

test("refuses a tab whose project is not a folder, and remembers a folder a tab opens", async () => {
  const client = await connect()
  await client.next("recent")
  client.send({ type: "tabs.save", tabs: [tab("/no/such/folder")] })
  expect(await client.next("error")).toMatchObject({ message: expect.stringContaining("not a folder") })
  expect(await client.next("recent")).toEqual({ type: "recent", projects: [] })
  const project = tempFolder("recent")
  client.send({ type: "tabs.save", tabs: [tab(project)] })
  expect((await client.next("recent")).projects).toContain(project)
  client.close()
})

test("sends the saved tabs back when it refuses a save, so the app's next save is taken", async () => {
  const client = await connect()
  const project = tempFolder("kept")
  await client.next("tabs")
  client.send({ type: "tabs.save", tabs: [tab(project)], active: "t1" })
  client.send({ type: "tabs.save", tabs: [tab(project), { ...tab("/no/such/folder"), id: "gone" }], active: "gone" })
  expect(await client.next("tabs")).toMatchObject({ tabs: [tab(project)], active: "t1" })
  await client.next("error")
  client.send({ type: "tabs.save", tabs: [tab(project), { ...tab(project), id: "t2" }], active: "t2" })
  client.send({ type: "thread.rename", tabId: "t2", title: "New" })
  expect(await client.next("error")).toMatchObject({ message: "The thread has not started yet." })
  client.close()
})

test("refuses a message about a folder that is not there, and tells plugins what is on screen as the tabs change", async () => {
  const visible = spyOn(Layouts.prototype, "sendVisible")
  const client = await connect()
  client.send({ type: "tabs.save", tabs: [tab(tempFolder("seen"))], active: "t1" })
  await client.next("recent")
  expect(visible).toHaveBeenCalled()
  visible.mockRestore()
  client.send({ type: "project.get", project: "/no/such/folder", part: "space" })
  expect(await client.next("error")).toMatchObject({ message: expect.stringContaining("not a folder") })
  client.close()
})

test("follows a thread's history with its embedded rows", async () => {
  const client = await connect()
  await client.next("recent")
  client.send({ type: "tabs.save", tabs: [tab(tempFolder("rows"))] })
  await client.next("recent")
  client.send({ type: "thread.clear", tabId: "t1" })
  expect(await client.next("session.history")).toMatchObject({ tabId: "t1", items: [], rows: [] })
  client.close()
})

test("clears the effort when the app sends null", async () => {
  const client = await connect()
  await client.next("settings")
  client.send({ type: "settings.update", change: { agent: { id: "codex", defaults: { effort: "high" } } } })
  expect((await client.next("settings")).settings.agents.codex.effort).toBe("high")
  client.send({ type: "settings.update", change: { agent: { id: "codex", defaults: { effort: null } } } })
  expect((await client.next("settings")).settings.agents.codex.effort).toBeUndefined()
  client.close()
})

test("keeps each project's commands apart", async () => {
  const one = tempFolder("one")
  const two = tempFolder("two")
  const client = await connect()
  client.send({ type: "commands.save", project: one, name: "Dev", processes: [{ name: "", command: "true" }], replacing: [] })
  expect(await client.next("project")).toMatchObject({ project: one, part: "commands", value: [{ name: "Dev" }] })
  client.send({ type: "project.get", project: two, part: "commands" })
  expect(await client.next("project")).toEqual({ type: "project", project: two, part: "commands", value: [] })
  client.send({ type: "project.get", project: one, part: "commands" })
  const saved = await client.next("project")
  expect(saved).toMatchObject({ project: one, part: "commands", value: [{ name: "Dev" }] })
  client.send({ type: "commands.remove", project: one, ids: (saved.value as readonly { id: string }[]).map((command) => command.id) })
  expect(await client.next("project")).toEqual({ type: "project", project: one, part: "commands", value: [] })
  client.close()
})

test("stops a command it started in a project", async () => {
  const [project, pids] = [tempFolder("stop"), tempFolder("pids")]
  const pidFile = join(pids, "wait")
  const client = await connect()
  client.send({ type: "commands.save", project, name: "wait", processes: [{ name: "wait", command: `echo $$ > ${pidFile}; exec sleep 20` }], replacing: [] })
  const ids = ((await client.next("project")).value as readonly { id: string }[]).map((command) => command.id)
  client.send({ type: "commands.run", project, ids })
  await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "")
  const runs = () => Bun.spawnSync(["kill", "-0", readFileSync(pidFile, "utf8").trim()]).exitCode === 0
  client.send({ type: "commands.stop", project, ids })
  await until(() => !runs())
  client.close()
})

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")

test("no longer serves a project icon over plain HTTP", async () => {
  core = begin()
  const project = tempFolder("icon")
  await Bun.write(`${project}/logo.svg`, "<svg/>")
  const url = `http://localhost/project-icon?dir=${encodeURIComponent(project)}&path=logo.svg`
  expect((await fetch(url, { unix: core.socket })).status).toBe(426)
  expect((await fetch(`http://127.0.0.1:${core.mcpPort}/project-icon?dir=${encodeURIComponent(project)}&path=logo.svg`)).status).toBe(404)
})

test("sends a project's icon over the socket and refuses a path outside it", async () => {
  const root = tempFolder("icon"), project = join(root, "web")
  await Bun.write(`${project}/logo.svg`, "<svg/>")
  await Bun.write(`${project}/notes.txt`, "hello")
  await Bun.write(`${root}/secret.png`, PNG)
  const client = await connect()
  const ask = async (path: string) => {
    client.send({ type: "asset.get", key: path, kind: "project-icon", project, path })
    return client.next("asset")
  }
  expect(await ask("logo.svg")).toEqual({ type: "asset", key: "logo.svg", mediaType: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") })
  expect(await ask("../secret.png")).toEqual({ type: "asset", key: "../secret.png", missing: true })
  expect(await ask("notes.txt")).toEqual({ type: "asset", key: "notes.txt", missing: true })
  expect(await ask("gone.png")).toEqual({ type: "asset", key: "gone.png", missing: true })
  client.send({ type: "asset.get", key: "no-project", kind: "project-icon", path: "logo.svg", reqId: "r1" })
  expect(await client.next("asset")).toEqual({ type: "asset", key: "no-project", missing: true, reqId: "r1" })
  client.close()
})

test("answers missing, with no error, for an asset of a project folder that is gone", async () => {
  const root = tempFolder("gone"), project = join(root, "web")
  await Bun.write(`${root}/shot.png`, PNG)
  const client = await connect()
  client.send({ type: "asset.get", key: "icon", kind: "project-icon", project, path: "logo.svg", reqId: "r1" })
  expect(await client.next("asset")).toEqual({ type: "asset", key: "icon", missing: true, reqId: "r1" })
  client.send({ type: "asset.get", key: "near", kind: "image", project, path: "shot.png", reqId: "r2" })
  expect(await client.next("asset")).toEqual({ type: "asset", key: "near", missing: true, reqId: "r2" })
  client.send({ type: "asset.get", key: "abs", kind: "image", project, path: `${root}/shot.png`, reqId: "r3" })
  expect(await client.next("asset")).toEqual({ type: "asset", key: "abs", mediaType: "image/png", data: PNG.toString("base64"), reqId: "r3" })
  expect(client.messages.filter((m) => m.type === "error")).toEqual([])
  client.close()
})

test("sends an image file over the socket by absolute, project or home path", async () => {
  const project = tempFolder("image")
  await Bun.write(`${project}/shots/one.png`, PNG)
  await Bun.write(`${project}/code.ts`, "export {}")
  const client = await connect()
  const ask = async (path: string, inProject?: string) => {
    client.send({ type: "asset.get", key: path, kind: "image", path, ...(inProject ? { project: inProject } : {}), reqId: path })
    return client.next("asset")
  }
  const found = (key: string) => ({ type: "asset" as const, key, mediaType: "image/png", data: PNG.toString("base64"), reqId: key })
  const missing = (key: string) => ({ type: "asset" as const, key, missing: true, reqId: key })
  // Bun reads HOME once, so the test reaches its temp folder from the real home instead of moving HOME.
  const fromHome = `~/${relative(homedir(), join(project, "shots/one.png"))}`
  expect(await ask(`${project}/shots/one.png`)).toEqual(found(`${project}/shots/one.png`))
  expect(await ask("shots/one.png", project)).toEqual(found("shots/one.png"))
  expect(await ask(fromHome)).toEqual(found(fromHome))
  expect(await ask("shots/one.png")).toEqual(missing("shots/one.png"))
  expect(await ask(`${project}/code.ts`)).toEqual(missing(`${project}/code.ts`))
  expect(await ask(`${project}/gone.png`)).toEqual(missing(`${project}/gone.png`))
  client.close()
})

test("reads an image for the view with its bytes and a stamp that changes with the file", async () => {
  const project = tempFolder("view")
  await Bun.write(`${project}/shot.png`, PNG)
  const client = await connect()
  client.send({ type: "file.read", project, path: "shot.png" })
  const first = (await client.next("file")).file
  expect(first).toMatchObject({ path: join(project, "shot.png"), image: true, mediaType: "image/png", data: PNG.toString("base64") })
  expect(first.stamp).toBeString()
  await Bun.write(`${project}/shot.png`, Buffer.concat([PNG, PNG]))
  client.send({ type: "file.read", project, path: "shot.png" })
  const second = (await client.next("file")).file
  expect(second.data).toBe(Buffer.concat([PNG, PNG]).toString("base64"))
  expect(second.stamp).not.toBe(first.stamp)
  client.send({ type: "file.read", project, path: "shot.png", stamp: second.stamp })
  expect((await client.next("file")).file).toEqual({ path: join(project, "shot.png"), image: true, stamp: second.stamp, unchanged: true })
  client.send({ type: "file.read", project, path: "shot.png", stamp: first.stamp })
  expect((await client.next("file")).file).toMatchObject({ data: second.data, stamp: second.stamp })
  client.close()
})

test("answers a plain request on its socket with no WebSocket", async () => {
  core = begin()
  expect((await fetch("http://localhost/", { unix: core.socket })).status).toBe(426)
})

test("answers what the app asks about a project and its files", async () => {
  const { dir: project } = gitRepo({ "src/app.ts": "one\n", "Procfile": "web: echo hi\nworker: true\n", "logo.svg": "<svg/>" })
  const client = await connect()
  const ask = async <K extends ProjectPart>(part: K) => {
    client.send({ type: "project.get", project, part })
    let found = await client.next("project")
    while (found.part !== part) found = await client.next("project")
    return found.value as ProjectParts[K]
  }
  client.send({ type: "commands.save", project, name: "Worker", processes: [{ name: "", command: "true" }], replacing: [] })
  await client.next("project")
  expect(await ask("commandSources")).toEqual([{ name: "Procfile", commands: [{ name: "web", command: "echo hi" }] }])
  expect(await ask("space")).toMatchObject({ branch: "main" })
  expect((await ask("worktrees")).map((worktree) => worktree.branch)).toEqual(["main"])
  expect(await ask("icons")).toContain("logo.svg")
  expect(await ask("plugins")).toEqual({ panels: [], setups: [], commands: [] })
  client.send({ type: "file.find", project, path: "app.ts" })
  expect(await client.next("file.found")).toEqual({ type: "file.found", project, path: "app.ts", file: join(project, "src", "app.ts") })
  client.send({ type: "file.read", project, path: "src/app.ts" })
  expect(await client.next("file")).toMatchObject({ project, path: "src/app.ts", file: { text: "one\n" } })
  client.send({ type: "files.search", project, query: "app", reqId: "req-search-1" })
  expect(await client.next("files.found")).toMatchObject({ project, query: "app", paths: ["src/app.ts"], reqId: "req-search-1" })
  client.send({ type: "files.list", project, reqId: "req-list-1" })
  expect(await client.next("files.listed")).toMatchObject({ project, paths: expect.arrayContaining(["src/app.ts"]), reqId: "req-list-1" })
  client.send({ type: "files.search", project: "/no/such/folder", query: "app", reqId: "req-search-err" })
  expect(await client.next("error")).toMatchObject({ message: expect.stringContaining("not a folder"), reqId: "req-search-err" })
  client.send({ type: "file.open", project, path: "gone.ts" })
  expect((await client.next("error")).message).toContain("can only open a file that exists")
  client.send({ type: "setups.get", project, reqId: "req-setups-1" })
  expect(await client.next("setups")).toMatchObject({ reqId: "req-setups-1" })
  const search = await import("./engine/project/project-files")
  const spy = (await import("bun:test")).spyOn(search, "searchFiles").mockImplementation(async () => {
    await Bun.sleep(40)
    return ["src/app.ts"]
  })
  try {
    client.send({ type: "files.search", project, query: "slow", reqId: "req-cancel" })
    client.send({ type: "cancel", reqId: "req-cancel" })
    client.send({ type: "file.find", project, path: "app.ts", reqId: "req-after-cancel" })
    expect(await client.next("file.found")).toMatchObject({ reqId: "req-after-cancel" })
  } finally {
    spy.mockRestore()
  }
  client.send({ type: "plugins.get" })
  expect((await client.next("plugins")).plugins).toEqual([])
  client.close()
})

test("aborts the read of a correlated request the client cancels, and sends nothing for it", async () => {
  const { dir: project } = gitRepo({ "src/app.ts": "one\n" })
  const client = await connect()
  const search = await import("./engine/project/project-files")
  let seen: AbortSignal | undefined
  const spy = spyOn(search, "searchFiles").mockImplementation(
    (_dir, _query, signal) =>
      new Promise((_, reject) => {
        seen = signal
        signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true })
      }),
  )
  try {
    client.send({ type: "files.search", project, query: "app", reqId: "req-cancel" })
    await until(() => seen !== undefined)
    client.send({ type: "cancel", reqId: "req-cancel" })
    await until(() => seen!.aborted)
    client.send({ type: "file.find", project, path: "app.ts", reqId: "req-after-cancel" })
    expect(await client.next("file.found")).toMatchObject({ reqId: "req-after-cancel" })
    expect(client.messages.filter((message) => "reqId" in message && message.reqId === "req-cancel")).toEqual([])
  } finally {
    spy.mockRestore()
  }
  client.close()
})

test("turns a plugin off in a project that is gone", async () => {
  const client = await connect()
  client.send({ type: "plugin.toggle", name: "notes", on: false, project: "/no/such/folder" })
  expect((await client.next("notice")).message).toBe("notes is off in /no/such/folder.")
  client.close()
})

test("closes its clients, stops listening and removes its socket when it stops", async () => {
  const client = await connect()
  const { socket, mcpPort } = core!
  core!.stop()
  core!.stop()
  core = undefined
  await until(client.closed)
  expect(existsSync(socket)).toBe(false)
  await expect(fetch("http://localhost/", { unix: socket })).rejects.toThrow()
  await expect(fetch(`http://127.0.0.1:${mcpPort}/mcp`)).rejects.toThrow()
})

test("core.stop still closes socket and cleans up even when window state save throws", async () => {
  const client = await connect()
  const { socket } = core!
  const { dir } = gitRepo({ "README.md": "# Comet\n" })
  client.send({ type: "tabs.save", tabs: [tab(dir)], active: "t1" })
  await client.next("tabs")
  const save = spyOn(windowState, "saveWindowState").mockImplementation(() => { throw new Error("ENOSPC") })
  const log = spyOn(console, "error").mockImplementation(() => {})
  try {
    core!.stop()
    core = undefined
    expect(existsSync(socket)).toBe(false)
  } finally {
    save.mockRestore()
    log.mockRestore()
  }
  client.close()
})

test("refuses a caller of Comet's tools that has no session's token", async () => {
  await connect()
  const ask = (authorization: string) => fetch(`http://127.0.0.1:${core!.mcpPort}/mcp`, { method: "POST", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })
  expect((await ask("Bearer secret")).status).toBe(401)
  expect((await ask("")).status).toBe(401)
})

test("serves only /mcp on the tools port, and never takes a client there", async () => {
  core = begin()
  expect((await fetch(`http://127.0.0.1:${core.mcpPort}/`)).status).toBe(404)
  const upgrade = await fetch(`http://127.0.0.1:${core.mcpPort}/`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" } })
  expect(upgrade.status).toBe(404)
  const ws = new WebSocket(`ws://127.0.0.1:${core.mcpPort}/`)
  const outcome = await new Promise<string>((resolve) => { ws.onopen = () => resolve("open"); ws.onerror = () => resolve("error"); ws.onclose = () => resolve("closed") })
  expect(outcome).not.toBe("open")
})

test("sends its status to a client after the welcome, and to every client as clients come and go", async () => {
  const first = await connect()
  const own = await first.next("core.status")
  expect(own).toEqual({ type: "core.status", pid: process.pid, version: expect.any(String), startedAt: expect.any(Number), activeTurns: 0, clients: 1, draining: false })
  const second = await connect(true)
  expect((await second.next("core.status")).clients).toBe(2)
  expect((await first.next("core.status")).clients).toBe(2)
  second.close()
  expect((await first.next("core.status")).clients).toBe(1)
  first.send({ type: "core.status" })
  expect((await first.next("core.status")).clients).toBe(1)
  first.close()
})

test("stops at once on core.stop, after telling its clients it drains", async () => {
  const shutdowns: boolean[] = []
  core = begin({ onShutdown: (restart) => { shutdowns.push(restart); core?.stop() } })
  const client = await connect(true)
  const closed = new Promise<number>((resolve) => client.ws.addEventListener("close", (e) => resolve(e.code), { once: true }))
  await client.next("core.status")
  client.send({ type: "core.stop" })
  expect((await client.next("core.status")).draining).toBe(true)
  expect(await closed).toBe(4002)
  await until(() => shutdowns.length > 0)
  expect(shutdowns).toEqual([false])
  core = undefined
})

test("core.stop with restart closes clients without the intentional-stop code so they reconnect", async () => {
  const shutdowns: boolean[] = []
  core = begin({ onShutdown: (restart) => { shutdowns.push(restart); core?.stop() } })
  const client = await connect(true)
  const closed = new Promise<number>((resolve) => client.ws.addEventListener("close", (e) => resolve(e.code), { once: true }))
  await client.next("core.status")
  client.send({ type: "core.stop", restart: true })
  expect((await client.next("core.status")).draining).toBe(true)
  expect(await closed).not.toBe(4002)
  await until(() => shutdowns.length > 0)
  expect(shutdowns).toEqual([true])
  core = undefined
})

const FAKE_CODEX = resolve(import.meta.dir, "..", "test", "wire", "fakes", "codex.ts")

async function withFakeCodex(work: () => Promise<void>) {
  const bin = tempFolder("bin"), shim = join(bin, "codex")
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CODEX}" "$@"\n`)
  chmodSync(shim, 0o755)
  // The core looks for Codex once in a process, so COMET_CODEX would come too late after another test and the turns would run on the real one.
  const path = spyOn(codexRuntime, "codexPath").mockReturnValue(shim)
  try {
    await work()
  } finally { path.mockRestore() }
}

test("on core.stop with whenIdle, waits for the running turn to end", () =>
  withFakeCodex(async () => {
    let shutdowns = 0
    core = begin({ onShutdown: () => void shutdowns++ })
    const client = await connect(true)
    await client.next("core.status")
    const { dir } = gitRepo({ "README.md": "# Comet\n" })
    client.send({ type: "tabs.save", tabs: [{ ...tab(dir), agent: "codex" }], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: "[slow]", newWorktree: false })
    await until(() => client.messages.some((m) => m.type === "session.event" && m.event.kind === "status" && m.event.busy), 8000)
    await until(() => client.messages.some((m) => m.type === "core.status" && m.activeTurns === 1), 8000)
    client.messages.length = 0
    client.send({ type: "core.stop", whenIdle: true })
    expect(await client.next("core.status")).toMatchObject({ activeTurns: 1, draining: true })
    await Bun.sleep(100)
    expect(shutdowns).toBe(0)
    client.send({ type: "session.interrupt", tabId: "t1" })
    expect(await client.next("core.status")).toMatchObject({ activeTurns: 0, draining: true })
    await until(() => shutdowns === 1, 8000)
    client.close()
  }), 15_000)

test("on core.stop with whenIdle, waits for the ended turn's Git capture before it stops", () =>
  withFakeCodex(async () => {
    const original = checkpoints.capture
    const held = Promise.withResolvers<void>()
    let holding = false, reached = false
    const spy = spyOn(checkpoints, "capture").mockImplementation(async (dir) => {
      if (holding) { reached = true; await held.promise }
      return original(dir)
    })
    try {
      let shutdowns = 0
      core = begin({ onShutdown: () => void shutdowns++ })
      const client = await connect(true)
      await client.next("core.status")
      const { dir } = gitRepo({ "README.md": "# Comet\n" })
      client.send({ type: "tabs.save", tabs: [{ ...tab(dir), agent: "codex" }], active: "t1" })
      client.send({ type: "session.send", tabId: "t1", text: "[slow]", newWorktree: false })
      // Wait until the driver actually starts the turn, after turns.begin's captureWithin has finished.
      await until(() => client.messages.some((m) => m.type === "session.event" && m.event.kind === "status" && m.event.busy), 8000)
      holding = true
      client.messages.length = 0
      client.send({ type: "core.stop", whenIdle: true })
      expect(await client.next("core.status")).toMatchObject({ activeTurns: 1, draining: true })
      client.send({ type: "session.interrupt", tabId: "t1" })
      expect(await client.next("core.status")).toMatchObject({ activeTurns: 0, draining: true })
      await until(() => reached, 8000)
      await Bun.sleep(80)
      expect(shutdowns).toBe(0)
      held.resolve()
      await until(() => shutdowns === 1, 8000)
      expect(client.messages.filter((m) => m.type === "error")).toEqual([])
      client.close()
    } finally {
      spy.mockRestore()
    }
  }), 15_000)

test("removing a worktree stops the commands that run in it, and no others", async () => {
  const home = process.env.HOME
  process.env.HOME = tempFolder("user")
  try {
    const [repo, pids] = [realpathSync(tempFolder("repo")), realpathSync(tempFolder("pids"))]
    const git = (...args: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo }).exitCode).toBe(0)
    git("init", "-q")
    git("commit", "-q", "--allow-empty", "-m", "one")
    const worktree = join(realpathSync(tempFolder("worktrees")), "side")
    git("worktree", "add", "-q", worktree)
    const client = await connect()
    client.send({ type: "tabs.save", tabs: [tab(worktree)] })
    client.send({
      type: "commands.save",
      project: repo,
      name: "wait",
      processes: [{ name: "wait", command: `echo $$ > "${pids}/\${COMET_SPACE_ROOT##*/}"; exec sleep 20` }],
      replacing: [],
    })
    let listed = await client.next("project")
    while (listed.part !== "commands" || listed.project !== repo) listed = await client.next("project")
    const ids = (listed.value as readonly { id: string }[]).map((command) => command.id)
    expect(ids).toHaveLength(1)
    for (const project of [repo, worktree]) client.send({ type: "commands.run", project, ids })
    const pid = (project: string) => (existsSync(join(pids, basename(project))) ? readFileSync(join(pids, basename(project)), "utf8").trim() : "")
    const runs = (project: string) => {
      const value = Number(pid(project))
      if (!Number.isInteger(value) || value <= 0) return false
      try {
        process.kill(value, 0)
        return true
      } catch {
        return false
      }
    }
    await until(() => pid(repo) !== "" && pid(worktree) !== "")
    expect(pid(repo)).not.toBe(pid(worktree))
    client.send({ type: "worktree.remove", tabId: "t1" })
    await client.next("worktree.removed")
    await until(() => !runs(worktree))
    expect(existsSync(worktree)).toBe(false)
    expect(runs(repo)).toBe(true)
    client.close()
  } finally {
    process.env.HOME = home
  }
})

test("serves the unified MCP gateway, including to Antigravity, over WebSocket", async () => {
  const project = tempFolder("ws-ext")

  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const msg = (await request.json()) as { id?: number; method: string }
      if (msg.method === "notifications/initialized") return new Response(null, { status: 202 })
      if (msg.method === "initialize") return Response.json({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { tools: {} } } })
      if (msg.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }, { name: "pong", description: "Pong", inputSchema: { type: "object" } }] } })
      }
      if (msg.method === "resources/list") return Response.json({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } })
      return new Response(null, { status: 404 })
    },
  })

  try {
    writeFileSync(join(process.env.COMET_HOME!, "mcp.json"), JSON.stringify({ mcpServers: { docs: { url: `http://127.0.0.1:${upstream.port}/mcp` } } }))
    const client = await connect()
    client.send({ type: "mcp.get", project, agent: "antigravity" })
    let mcpMsg = await client.next("mcp")
    while (mcpMsg.servers?.[0]?.status === "pending") mcpMsg = await client.next("mcp")
    expect(mcpMsg).toEqual({
      type: "mcp",
      project,
      agent: "antigravity",
      servers: [{ name: "docs", status: "connected", scope: "user", ownProject: false, target: `http://127.0.0.1:${upstream.port}/mcp`, tools: 2, toggleable: true }],
    })

    client.send({ type: "mcp.toggle", project, agent: "antigravity", name: "docs", enabled: false })
    expect((await client.next("mcp")).servers).toMatchObject([{ name: "docs", status: "disabled", tools: 0 }])

    client.send({ type: "mcp.toggle", project, agent: "antigravity", name: "docs", enabled: true })
    let reenabled = await client.next("mcp")
    while (reenabled.servers?.[0]?.status === "pending") reenabled = await client.next("mcp")
    expect(reenabled.servers).toMatchObject([{ name: "docs", status: "connected", tools: 2 }])

    client.close()
  } finally {
    upstream.stop(true)
  }
})

test("streams terminal input, output, and taken over binary WebSocket frames", async () => {
  const project = tempFolder("pty-bin")
  const client = await connect()
  await client.next("recent")
  client.send({
    type: "tabs.save",
    tabs: [{ ...tab(project), terminals: [{ id: "term-bin", title: "Terminal" }] }],
    active: "t1",
  })
  await client.next("recent")
  client.send({ type: "terminal.open", id: "term-bin", cols: 80, rows: 24 })
  client.sendBinary(encodePtyInput("term-bin", "echo comet-bin-$((40+2))\r"))
  const dec = new TextDecoder()
  let output = ""
  await until(() => {
    for (const frame of client.binary.splice(0)) {
      if (frame.type === "terminal.output" && frame.id === "term-bin") output += dec.decode(frame.data, { stream: true })
    }
    return output.includes("comet-bin-42")
  })
  client.sendBinary(encodePtyTaken("term-bin", output.length))
  client.close()
})

test("sends the agents to a client right after the welcome", async () => {
  const client = await connect()
  await client.next("agents")
  client.close()
})

async function twoClients() {
  const a = await connect(), b = await connect(true)
  await Promise.all([a.next("tabs"), b.next("tabs"), a.next("recent"), b.next("recent")])
  return { a, b }
}

test("mirrors a save from one client to the others, and does not echo it back", async () => {
  const { a, b } = await twoClients()
  const project = tempFolder("mirror")
  const two = [tab(project), { ...tab(project), id: "t2" }]
  a.send({ type: "tabs.save", tabs: two, active: "t2" })
  expect(await b.next("tabs")).toEqual({ type: "tabs", tabs: two, active: "t2" })
  a.send({ type: "tabs.save", tabs: two, active: "t1" })
  expect(await b.next("tabs")).toEqual({ type: "tabs", tabs: two, active: "t1" })
  a.send({ type: "tabs.save", tabs: two, active: "t1" })
  a.send({ type: "tabs.save", tabs: [tab(project)], active: "t1" })
  expect(await b.next("tabs")).toEqual({ type: "tabs", tabs: [tab(project)], active: "t1" })
  expect(b.messages.filter((m) => m.type === "tabs")).toEqual([])
  expect(a.messages.filter((m) => m.type === "tabs")).toEqual([])
  a.close(); b.close()
})

test("reverts only the client whose save it refuses, when nothing else changed", async () => {
  const { a, b } = await twoClients()
  const project = tempFolder("refused")
  a.send({ type: "tabs.save", tabs: [tab(project)], active: "t1" })
  await b.next("tabs")
  a.send({ type: "tabs.save", tabs: [tab(project), { ...tab("/no/such/folder"), id: "gone" }], active: "gone" })
  expect(await a.next("tabs")).toEqual({ type: "tabs", tabs: [tab(project)], active: "t1" })
  await a.next("error")
  a.send({ type: "tabs.save", tabs: [], active: undefined })
  expect(await b.next("tabs")).toEqual({ type: "tabs", tabs: [] })
  expect(b.messages.filter((m) => m.type === "tabs" || m.type === "error")).toEqual([])
  a.close(); b.close()
})

test("streams binary terminal bytes only to clients that opened that terminal", async () => {
  const { a, b } = await twoClients()
  const project = tempFolder("pty-scope")
  a.send({ type: "tabs.save", tabs: [{ ...tab(project), terminals: [{ id: "t-only-a", title: "Terminal" }] }], active: "t1" })
  await b.next("tabs")
  a.send({ type: "terminal.open", id: "t-only-a", cols: 80, rows: 24 })
  a.sendBinary(encodePtyInput("t-only-a", "echo scoped-pty-xyz\r"))
  const dec = new TextDecoder()
  let output = ""
  await until(() => {
    for (const frame of a.binary.splice(0)) {
      if (frame.type === "terminal.output" && frame.id === "t-only-a") output += dec.decode(frame.data, { stream: true })
    }
    return output.includes("scoped-pty-xyz")
  })
  expect(b.binary).toEqual([])
  a.close(); b.close()
})

test("enforces local-only privilege boundary on remote connections and drives power assertions", async () => {
  const powerCalls: string[][] = []
  let powerKills = 0
  core = begin({ remote: { port: 0, bindAddresses: ["127.0.0.1"] }, power: { platform: "darwin", spawn: (args) => { powerCalls.push([...args]); return { kill: () => { powerKills++ } } } } })
  const local = await connect(true)
  local.send({ type: "devices.toggle", enabled: true })
  expect((await local.next("devices.state")).state).toMatchObject({ enabled: true, listening: true })
  local.send({ type: "devices.awake", stayAwakePluggedIn: true })
  await local.next("devices.state")
  expect(powerCalls.at(-1)?.slice(0, 2)).toEqual(["-s", "-w"])

  local.send({ type: "devices.pair.start" })
  const pairing = (await local.next("devices.state")).state.pairing!, keys = generateDeviceKeypair()
  const rws = new WebSocket(`ws://127.0.0.1:${core.remotePort()}`), remoteMsgs: (RemoteServerMessage | CoreMessage)[] = []
  let remoteClose: number | undefined
  rws.onmessage = (e) => remoteMsgs.push(JSON.parse(String(e.data)))
  rws.onclose = (e) => { remoteClose = e.code }
  await new Promise((resolve) => (rws.onopen = resolve))
  await until(() => remoteMsgs.some((m) => m.type === "remote.challenge"))
  const ch = remoteMsgs.find((m) => m.type === "remote.challenge") as Extract<RemoteServerMessage, { type: "remote.challenge" }>
  rws.send(JSON.stringify({ type: "remote.pair", pairingCode: pairing.code, name: "Remote Client", publicKey: keys.publicKey, signature: signPairChallenge(keys.privateKey, ch.serverId, ch.nonce, pairing.code) }))
  await until(() => remoteMsgs.some((m) => m.type === "remote.pair.pending"))
  const pending = (await local.next("devices.state")).state.pairing?.pending!
  expect(pending.confirmCode).toBe(deriveConfirmCode(ch.serverId, ch.nonce, pairing.code, keys.publicKey))

  local.send({ type: "devices.pair.approve", id: pending.id })
  await until(() => remoteMsgs.some((m) => m.type === "remote.ready"))
  rws.send(HELLO)
  await until(() => remoteMsgs.some((m) => m.type === "welcome"))
  remoteMsgs.length = 0

  for (const forbidden of [{ type: "devices.get" }, { type: "devices.toggle", enabled: false }, { type: "core.stop" }, { type: "file.open", project: "/tmp", path: "a" }, { type: "launch.consume", id: "1", dir: "/tmp", reqId: "req-lc" }, { type: "agent.signIn", agent: "codex" }] satisfies ClientMessage[]) rws.send(JSON.stringify(forbidden))
  await until(() => remoteMsgs.filter((m) => m.type === "error").length >= 6)
  const errors = remoteMsgs.filter((m): m is Extract<CoreMessage, { type: "error" }> => m.type === "error")
  expect(errors.every((e) => e.message === "Only the Mac running Comet can do that.")).toBe(true)
  expect(errors.some((e) => e.reqId === "req-lc")).toBe(true)

  rws.send(JSON.stringify({ type: "mcp.server.signIn", name: "linear" } satisfies ClientMessage))
  await until(() => remoteMsgs.filter((m) => m.type === "error").length >= 7)
  expect(remoteMsgs.filter((m) => m.type === "error").at(-1)).toMatchObject({ type: "error", message: "Only the Mac running Comet can open a local browser sign-in." })

  rws.send(JSON.stringify({ type: "terminal.host", colors: { foreground: "#ffffff", background: "#000000", palette: Array.from({ length: 16 }, () => "#111111") }, cell: { width: 10, height: 20 }, dark: true } satisfies ClientMessage))
  await Bun.sleep(20)
  expect(remoteMsgs.filter((m) => m.type === "error")).toHaveLength(7)

  rws.send(JSON.stringify({ type: "terminal.read", id: "command-never-ran", reqId: "req-tr" } satisfies ClientMessage))
  const answer = () => remoteMsgs.find((m) => "reqId" in m && m.reqId === "req-tr")
  await until(() => answer() !== undefined)
  expect(answer()).toEqual({ type: "terminal.screen", id: "command-never-ran", rev: 0, cols: 120, rows: 30, running: false, text: "", reqId: "req-tr" })

  local.send({ type: "devices.toggle", enabled: false })
  await until(() => remoteClose === 4003 && powerKills >= 1)
  local.close()
})

test("keeps the Mac awake after a turn until the end reached the device, or the device is removed", () =>
  withFakeCodex(async () => {
    const devices = new DeviceStore(), sent: { token: string }[] = [], { dir } = gitRepo({ "README.md": "# Comet\n" })
    const { id } = devices.addDevice({ name: "Phone", publicKey: generateDeviceKeypair().publicKey }), file = join(process.env.COMET_HOME!, "devices.json")
    devices.setEnabled(true)
    // The core has a key of its own, so it reads a registration only in plain text, as an earlier Comet saved it.
    const saved = JSON.parse(readFileSync(file, "utf8"))
    saved.devices[0].push = { token: "0f".repeat(32), key: Buffer.alloc(32, 7).toString("base64"), finished: true, phone: true }
    writeFileSync(file, JSON.stringify(saved))
    let awake = false, locked = false
    core = begin({
      remote: { port: 0, bindAddresses: ["127.0.0.1"] }, power: { platform: "darwin", spawn: () => { awake = true; return { kill: () => { awake = false } } } },
      push: { url: "http://relay.test/v1/push", tickMs: 50, atMacPollMs: 50, presence: async () => ({ locked, idleMs: 0 }), fetcher: async (_, init) => { sent.push(JSON.parse(String(init.body))); return new Response() } },
    })
    const client = await connect(true)
    client.send({ type: "tabs.save", tabs: [{ ...tab(dir), agent: "codex" }], active: "t1" })
    // A fake turn can start and end in one batch of messages, so the two are read from one list, in order.
    const runTurn = async (text: string) => {
      const from = client.messages.length
      client.send({ type: "session.send", tabId: "t1", text, newWorktree: false })
      await until(() => {
        const turns = client.messages.slice(from).flatMap((m) => (m.type === "core.status" ? [m.activeTurns] : [])), started = turns.indexOf(1)
        return started >= 0 && turns.includes(0, started)
      }, 8000)
    }
    await runTurn("Hi")
    expect(awake).toBe(true)
    locked = true
    await until(() => sent.length > 0 && !awake, 8000)
    expect(sent).toEqual([expect.objectContaining({ token: "0f".repeat(32), tabId: "t1" })])

    locked = false
    await runTurn("Again")
    expect(awake).toBe(true)
    client.send({ type: "devices.remove", id })
    await until(() => !awake, 1000)
    client.close()
  }), 30_000)

test("does not re-push a delivered turn across undo-close, and delivers an undelivered turn once restored", () =>
  withFakeCodex(async () => {
    const devices = new DeviceStore(), sent: { token: string }[] = [], { dir } = gitRepo({ "README.md": "# Comet\n" })
    devices.addDevice({ name: "Phone", publicKey: generateDeviceKeypair().publicKey })
    devices.setEnabled(true)
    const file = join(process.env.COMET_HOME!, "devices.json")
    const saved = JSON.parse(readFileSync(file, "utf8"))
    saved.devices[0].push = { token: "0f".repeat(32), key: Buffer.alloc(32, 7).toString("base64"), finished: true, phone: true }
    writeFileSync(file, JSON.stringify(saved))
    let awake = false, locked = false
    core = begin({
      remote: { port: 0, bindAddresses: ["127.0.0.1"] },
      power: { platform: "darwin", spawn: () => { awake = true; return { kill: () => { awake = false } } } },
      push: { url: "http://relay.test/v1/push", tickMs: 50, atMacPollMs: 50, presence: async () => ({ locked, idleMs: 0 }), fetcher: async (_, init) => { sent.push(JSON.parse(String(init.body))); return new Response() } },
    })
    const client = await connect(true)
    const savedTab = { ...tab(dir), agent: "codex" as const }
    client.send({ type: "tabs.save", tabs: [savedTab], active: "t1" })
    const runTurn = async (text: string) => {
      const from = client.messages.length
      client.send({ type: "session.send", tabId: "t1", text, newWorktree: false })
      await until(() => {
        const turns = client.messages.slice(from).flatMap((m) => (m.type === "core.status" ? [m.activeTurns] : [])), started = turns.indexOf(1)
        return started >= 0 && turns.includes(0, started)
      }, 8000)
    }

    await runTurn("Delivered")
    locked = true
    await until(() => sent.length === 1 && !awake, 8000)
    client.send({ type: "tabs.save", tabs: [], active: undefined })
    await Bun.sleep(40)
    client.send({ type: "tabs.save", tabs: [savedTab], active: "t1" })
    await Bun.sleep(150)
    expect(sent).toHaveLength(1)
    expect(awake).toBe(false)

    locked = false
    await runTurn("Undelivered")
    expect(awake).toBe(true)
    client.send({ type: "tabs.save", tabs: [], active: undefined })
    await until(() => !awake, 1000)
    locked = true
    client.send({ type: "tabs.save", tabs: [savedTab], active: "t1" })
    await until(() => sent.length === 2 && !awake, 8000)
    expect(sent).toHaveLength(2)
    client.close()
  }), 30_000)

test("pushes a pending approval within tickMs after locking the Mac instead of waiting for atMacPollMs", () =>
  withFakeCodex(async () => {
    const devices = new DeviceStore(), sent: { token: string }[] = [], { dir } = gitRepo({ "README.md": "# Comet\n" })
    devices.addDevice({ name: "Phone", publicKey: generateDeviceKeypair().publicKey })
    devices.setEnabled(true)
    const file = join(process.env.COMET_HOME!, "devices.json")
    const saved = JSON.parse(readFileSync(file, "utf8"))
    saved.devices[0].push = { token: "0f".repeat(32), key: Buffer.alloc(32, 7).toString("base64"), finished: true, phone: true }
    writeFileSync(file, JSON.stringify(saved))
    let locked = false, presenceChecks = 0
    core = begin({
      remote: { port: 0, bindAddresses: ["127.0.0.1"] },
      power: { platform: "darwin", spawn: () => ({ kill: () => {} }) },
      push: {
        url: "http://relay.test/v1/push",
        tickMs: 40,
        atMacPollMs: 5_000,
        presence: async () => { presenceChecks++; return { locked, idleMs: 0 } },
        fetcher: async (_, init) => { sent.push(JSON.parse(String(init.body))); return new Response() },
      },
    })
    const client = await connect(true)
    client.send({ type: "tabs.save", tabs: [{ ...tab(dir), agent: "codex" }], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: "[ask-permission]", newWorktree: false })
    await until(
      () => client.messages.some((m) => m.type === "session.event" && m.event.kind === "item" && m.event.item.type === "permission" && !m.event.item.answered) && presenceChecks >= 1,
      8_000,
    )
    expect(sent).toHaveLength(0)

    locked = true
    const lockedAt = Date.now()
    await until(() => sent.length === 1, 1_500)
    expect(Date.now() - lockedAt).toBeLessThan(1_500)
    client.close()
  }), 20_000)

test("does not register focus on hello so blurring the Mac still updates layout focus while other clients connect", async () => {
  const focus = spyOn(Layouts.prototype, "setClientFocus")
  const { a, b } = await twoClients()
  expect(focus).not.toHaveBeenCalled()
  a.send({ type: "window.focus", focused: false })
  await until(() => focus.mock.calls.length === 1)
  expect(focus.mock.calls[0]?.[1]).toBe(false)
  focus.mockRestore()
  a.close(); b.close()
})
