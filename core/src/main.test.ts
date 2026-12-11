import { decodePtyFrame, encodePtyInput, MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, type CoreReady } from "@comet/protocol"
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"

const children: ReturnType<typeof Bun.spawn>[] = []
const roots: string[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL")
    await child.exited
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// A socket path must stay under macOS's 103 bytes, so the test uses /tmp, not the system temp folder.
function shortRoot() {
  const root = mkdtempSync("/tmp/cm-")
  roots.push(root)
  return root
}

function spawnMain(root: string, env: Record<string, string>, args: string[]) {
  const { COMET_SOCKET: _, COMET_SOCKET_MODE: __, ...inherited } = process.env
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), ...args], {
    env: { ...inherited, HOME: root, COMET_HOME: join(root, "comet"), SHELL: "/bin/sh", ...env },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  })
  children.push(child)
  return child
}

async function start(env: Record<string, string>, args: string[] = []) {
  const root = shortRoot()
  const child = spawnMain(root, env, args)
  const reader = child.stdout.getReader()
  let line = ""
  while (!line.includes("\n")) {
    const { done, value } = await reader.read()
    if (done) throw new Error(`The core printed no ready line: ${await new Response(child.stderr).text()}`)
    line += new TextDecoder().decode(value)
  }
  reader.releaseLock()
  return { child, root, ready: JSON.parse(line.split("\n")[0]!) as CoreReady & Record<string, unknown> }
}

async function greet(socket: string) {
  const ws = new WebSocket(`ws+unix://${socket}`)
  const welcome = new Promise<{ type: string; ok: boolean }>((resolve, reject) => {
    ws.onmessage = ({ data }) => resolve(JSON.parse(String(data)))
    ws.onerror = () => reject(new Error("The socket failed."))
  })
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)))
  ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, minProtocol: MIN_PROTOCOL_VERSION, appVersion: "test" }))
  const reply = await welcome
  ws.close()
  return reply
}

// Runs a line in a terminal the core opens, and returns what the terminal printed by the time `until` matches.
async function terminalOutput(socket: string, project: string, line: string, until: RegExp) {
  const ws = new WebSocket(`ws+unix://${socket}`)
  ws.binaryType = "arraybuffer"
  let output = ""
  ws.onmessage = ({ data }) => {
    if (!(data instanceof ArrayBuffer)) return
    const frame = decodePtyFrame(new Uint8Array(data))
    if (frame.type === "terminal.output") output += new TextDecoder().decode(frame.data)
  }
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)))
  ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, minProtocol: MIN_PROTOCOL_VERSION, appVersion: "test" }))
  const tab = { id: "t1", title: "New session", project, terminals: [{ id: "term", title: "Terminal" }], agent: "claude", model: "default", permissionMode: "default" }
  ws.send(JSON.stringify({ type: "tabs.save", tabs: [tab], active: "t1" }))
  ws.send(JSON.stringify({ type: "terminal.open", id: "term", cols: 80, rows: 24 }))
  ws.send(Buffer.from(encodePtyInput("term", `${line}\r`)))
  const end = Date.now() + 10_000
  while (!until.test(output) && Date.now() < end) await Bun.sleep(20)
  ws.close()
  return output
}

describe.skipIf(process.platform !== "darwin")("main", () => {
  test("listens on --socket over COMET_SOCKET, and keeps COMET_SOCKET from the programs it runs", async () => {
    const root = shortRoot(), socket = join(root, "arg.sock"), ignored = join(root, "env.sock")
    const { ready } = await start({ COMET_SOCKET: ignored }, ["--socket", socket])
    expect(ready.socket).toBe(socket)
    expect(existsSync(ignored)).toBe(false)
    expect(await greet(socket)).toMatchObject({ type: "welcome", ok: true })
    const output = await terminalOutput(socket, root, 'echo "sock=[${COMET_SOCKET-unset}]"', /sock=\[[^\]$]*\]/)
    expect(output).toMatch(/sock=\[unset\]/)
  }, 20_000)

  test("exits 0 and leaves the socket alone when a live core already owns it", async () => {
    const socket = join(shortRoot(), "c.sock")
    const { child: first } = await start({}, ["--socket", socket])
    const second = spawnMain(shortRoot(), {}, ["--socket", socket])
    expect(await second.exited).toBe(0)
    expect(await new Response(second.stderr).text()).toContain(`Comet core is already running at ${socket}.`)
    expect(first.exitCode).toBeNull()
    expect(await greet(socket)).toMatchObject({ type: "welcome", ok: true })
  }, 20_000)

  test("listens on COMET_SOCKET, prints only the socket and pid, and outlives its stdin", async () => {
    const socket = join(shortRoot(), "c.sock")
    const { child, ready } = await start({ COMET_SOCKET: socket })
    expect(ready).toEqual({ socket, pid: child.pid })
    expect("token" in ready).toBe(false)
    expect(statSync(socket).mode & 0o777).toBe(0o600)

    child.stdin!.end()
    await Bun.sleep(300)
    expect(child.exitCode).toBeNull()
    expect(await greet(socket)).toMatchObject({ type: "welcome", ok: true })
  }, 20_000)

  test("puts its socket in a run folder only its owner may open, and SIGTERM removes the socket and its meta file", async () => {
    const { child, root, ready } = await start({})
    expect(ready.socket).toBe(join(root, "comet", "run", "core.sock"))
    expect(statSync(join(root, "comet", "run")).mode & 0o777).toBe(0o700)
    expect(statSync(ready.socket).mode & 0o777).toBe(0o600)
    expect(existsSync(`${ready.socket}.json`)).toBe(true)

    child.kill("SIGTERM")
    expect(await child.exited).toBe(0)
    expect(existsSync(ready.socket)).toBe(false)
    expect(existsSync(`${ready.socket}.json`)).toBe(false)
  }, 20_000)
})
