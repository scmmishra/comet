import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { MIN_PROTOCOL_VERSION, PROTOCOL_FEATURES, PROTOCOL_VERSION } from "@comet/protocol"
import { tempFolder, useTempHome } from "../test-support"
import { answerHello } from "./handshake"
import { LAUNCH_AGENT_LABEL, coreLogPath, handOver, launchAgentPath, queryCoreStatus, reloadOldJob, renderLaunchAgentPlist, startDetachedCore, startedByOldJob, stopCoreOverSocket, waitForCoreStop, writeLaunchAgent } from "./service"

beforeEach(() => useTempHome())

let stopFake: (() => void) | undefined
afterEach(() => { stopFake?.(); stopFake = undefined })

const socketPath = () => `/tmp/cs-${process.pid}-${crypto.randomUUID().slice(0, 8)}.sock`

function startFakeCore(socket: string, activeTurns = 0) {
  const startedAt = Date.now()
  let clients = 0
  let draining = false
  const server = Bun.serve({
    unix: socket,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 426 }) },
    websocket: {
      close() { clients = Math.max(0, clients - 1) },
      message(ws, raw) {
        const text = String(raw)
        const parsed = JSON.parse(text) as { type: string; whenIdle?: boolean }
        if (parsed.type === "hello") {
          const { welcome } = answerHello(text, { min: MIN_PROTOCOL_VERSION, max: PROTOCOL_VERSION, coreVersion: "0.7.1" })
          clients++
          ws.send(JSON.stringify(welcome))
          ws.send(JSON.stringify({ type: "core.status", pid: process.pid, version: "0.7.1", startedAt, activeTurns, clients, draining }))
        } else if (parsed.type === "core.stop") {
          draining = true
          ws.send(JSON.stringify({ type: "core.status", pid: process.pid, version: "0.7.1", startedAt, activeTurns, clients, draining }))
          if (!parsed.whenIdle || activeTurns === 0) {
            setTimeout(() => stop(), 10)
          }
        }
      },
    },
  })
  const stop = () => { server.stop(true); rmSync(socket, { force: true }) }
  stopFake = stop
  return { stop }
}

test("renders a launch agent that restarts a crashed core and leaves a stopped one stopped", () => {
  const plist = renderLaunchAgentPlist({ bun: "/A&B/bun", coreDir: "/core <dir>", coreArgs: ["--aot-program-file", "/core/main.aot"], logPath: "/logs/core.log" })
  expect(plist).toStartWith('<?xml version="1.0" encoding="UTF-8"?>')
  expect(plist).toContain(`<key>Label</key>\n  <string>${LAUNCH_AGENT_LABEL}</string>`)
  expect(plist).toContain("<array>\n    <string>/A&amp;B/bun</string>\n    <string>--aot-program-file</string>\n    <string>/core/main.aot</string>\n    <string>--app-priority</string>\n  </array>")
  expect(plist).toContain("<key>WorkingDirectory</key>\n  <string>/core &lt;dir&gt;</string>")
  expect(plist).toContain("<key>ProcessType</key>\n  <string>Interactive</string>")
  expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>")
  expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<dict>[\s\S]*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/)
  expect(plist.match(/<string>\/logs\/core\.log<\/string>/g)).toHaveLength(2)
  expect(plist).toContain("<key>StandardOutPath</key>\n  <string>/logs/core.log</string>")
  expect(plist).toContain("<key>StandardErrorPath</key>\n  <string>/logs/core.log</string>")
  expect(plist).not.toContain("A&B")
  if (process.platform === "darwin") {
    const lint = Bun.spawnSync(["/usr/bin/plutil", "-lint", "-"], { stdin: new TextEncoder().encode(plist), stdout: "pipe" })
    expect(lint.exitCode).toBe(0)
  }
})

test("puts the launch agent and the core log where launchd and the user look", () => {
  expect(launchAgentPath("/Users/me")).toBe("/Users/me/Library/LaunchAgents/app.comet.core.plist")
  expect(coreLogPath("/x/run/core.sock")).toBe("/x/run/core.log")
})

test("reads the status of a running core, leaving its own connection out, then stops it", async () => {
  const socket = socketPath()
  startFakeCore(socket)
  const first = await queryCoreStatus(socket)
  expect(first?.welcome).toMatchObject({ type: "welcome", ok: true, features: PROTOCOL_FEATURES })
  expect(first?.status).toEqual({ type: "core.status", pid: process.pid, version: "0.7.1", startedAt: expect.any(Number), activeTurns: 0, clients: 0, draining: false })

  const other = new WebSocket(`ws+unix://${socket}`)
  await new Promise((resolve) => other.addEventListener("open", resolve))
  const welcomed = new Promise((resolve) => other.addEventListener("message", resolve, { once: true }))
  other.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, minProtocol: MIN_PROTOCOL_VERSION, appVersion: "test" }))
  await welcomed
  expect((await queryCoreStatus(socket))?.status.clients).toBe(1)

  expect(await stopCoreOverSocket(socket, { whenIdle: false })).toEqual({ stopped: true, draining: true, activeTurns: 0 })
  expect(existsSync(socket)).toBe(false)
  expect(await queryCoreStatus(socket)).toBeUndefined()
  expect(await stopCoreOverSocket(socket)).toBeUndefined()
})

test("stops an idle core at once when asked to stop when idle", async () => {
  const socket = socketPath()
  startFakeCore(socket)
  expect(await stopCoreOverSocket(socket, { whenIdle: true })).toEqual({ stopped: true, draining: true, activeTurns: 0 })
  expect(existsSync(socket)).toBe(false)
})

test("drains without stopping when active turns are running and whenIdle is set", async () => {
  const socket = socketPath()
  startFakeCore(socket, 2)
  expect(await stopCoreOverSocket(socket, { whenIdle: true })).toEqual({ stopped: false, draining: true, activeTurns: 2 })
  expect(existsSync(socket)).toBe(true)
})

test("finds no core where no socket is", async () => {
  expect(await queryCoreStatus(`${tempFolder("none")}/core.sock`)).toBeUndefined()
})

const mode = (path: string) => statSync(path).mode & 0o777
// The core log sits beside the socket, so each detached core gets a folder of its own under /tmp.
const ownSocket = () => join(mkdtempSync("/tmp/cs-"), "core.sock")

test("writeLaunchAgent makes the plist's folder and a log folder only its owner may open, and writes a plist launchd reads", () => {
  const home = tempFolder("agent")
  const plistPath = join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`)
  const logPath = join(home, "comet", "run", "core.log")
  const core = { bun: "/bin/bun", coreDir: "/core", coreArgs: ["--aot-program-file", "/core/main.aot"] }
  writeLaunchAgent({ plistPath, logPath, core })
  expect(existsSync(join(home, "Library", "LaunchAgents"))).toBe(true)
  expect(mode(join(home, "comet", "run"))).toBe(0o700)
  expect(existsSync(logPath)).toBe(false)
  const written = readFileSync(plistPath, "utf8")
  expect(written).toBe(renderLaunchAgentPlist({ ...core, logPath }))
  if (process.platform === "darwin") {
    expect(Bun.spawnSync(["/usr/bin/plutil", "-lint", plistPath], { stdout: "pipe" }).exitCode).toBe(0)
  }
})

// A stand-in for main.ts: it records how it was started, then listens on the socket it was given.
const FAKE_MAIN = `
const at = process.argv.indexOf("--socket")
const socket = process.argv[at + 1]
await Bun.write(process.env.FAKE_MAIN_OUT, JSON.stringify({ argv: process.argv.slice(2), cometSocket: process.env.COMET_SOCKET ?? null, pid: process.pid }))
Bun.serve({ unix: socket, fetch: () => new Response("ok") })
`

test("startDetachedCore passes the socket as --socket and keeps COMET_SOCKET out of the core's environment", async () => {
  const dir = tempFolder("detached"), mainScript = join(dir, "main.ts"), out = join(dir, "out.json")
  writeFileSync(mainScript, FAKE_MAIN)
  const socket = ownSocket()
  const previous = { socket: process.env.COMET_SOCKET, out: process.env.FAKE_MAIN_OUT }
  process.env.COMET_SOCKET = "/tmp/elsewhere.sock"
  process.env.FAKE_MAIN_OUT = out
  let pid: number | undefined
  try {
    expect(await startDetachedCore({ coreArgs: [mainScript], cwd: dir, socketPath: socket })).toEqual({ started: true, alreadyRunning: false })
    const seen = JSON.parse(readFileSync(out, "utf8")) as { argv: string[]; cometSocket: string | null; pid: number }
    pid = seen.pid
    expect(seen.argv).toEqual(["--socket", socket])
    expect(seen.cometSocket).toBeNull()
    expect(existsSync(coreLogPath(socket))).toBe(true)
  } finally {
    if (pid) process.kill(pid, "SIGKILL")
    rmSync(join(socket, ".."), { recursive: true, force: true })
    for (const [key, value] of [["COMET_SOCKET", previous.socket], ["FAKE_MAIN_OUT", previous.out]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}, 15_000)

test("startDetachedCore starts nothing when a live core owns the socket", async () => {
  const socket = ownSocket()
  startFakeCore(socket)
  const dir = tempFolder("taken"), mainScript = join(dir, "main.ts")
  writeFileSync(mainScript, "throw new Error('must not start')")
  expect(await startDetachedCore({ coreArgs: [mainScript], cwd: dir, socketPath: socket })).toEqual({ started: false, alreadyRunning: true })
  expect(existsSync(coreLogPath(socket))).toBe(false)
  rmSync(join(socket, ".."), { recursive: true, force: true })
})

test("a core that must restart has launchd start the next one, only on the service's socket and with the service installed", () => {
  const home = tempFolder("handover"), socket = join(home, ".comet", "run", "core.sock"), started: string[] = []
  const start = (plist: string) => void started.push(plist)
  expect(handOver(socket, home, start)).toBe(75)
  expect(started).toEqual([])
  writeLaunchAgent({ plistPath: launchAgentPath(home), logPath: coreLogPath(socket) })
  expect(handOver(join(home, "other.sock"), home, start)).toBe(75)
  expect(started).toEqual([])
  expect(handOver(socket, home, start)).toBe(75)
  expect(started).toEqual([launchAgentPath(home)])
  expect(handOver(socket, home, () => { throw new Error("launchctl failed") })).toBe(75)
})

test("sees that a core stopped when the next one already took its socket", async () => {
  const socket = socketPath(), first = startFakeCore(socket)
  const stopped = waitForCoreStop(socket, 5_000)
  first.stop()
  startFakeCore(socket)
  expect(await stopped).toBe(true)
})

test("only a core that launchd started from an older plist has its job loaded again", () => {
  const home = tempFolder("old-job"), socket = join(home, ".comet", "run", "core.sock")
  const old = { home, argv: ["bun", "main.ts"], ppid: 1, service: LAUNCH_AGENT_LABEL }
  expect(startedByOldJob(socket, old)).toBe(false)
  writeLaunchAgent({ plistPath: launchAgentPath(home), logPath: coreLogPath(socket) })
  expect(startedByOldJob(socket, old)).toBe(true)
  const plist = readFileSync(launchAgentPath(home), "utf8")
  const argv = [...plist.match(/<array>([^]*)<\/array>/)![1]!.matchAll(/<string>(.*)<\/string>/g)].map((match) => match[1]!)
  expect(startedByOldJob(socket, { ...old, argv })).toBe(false)
  expect(startedByOldJob(join(home, "other.sock"), old)).toBe(false)
  expect(startedByOldJob(socket, { ...old, ppid: 4242 })).toBe(false)
  expect(startedByOldJob(socket, { ...old, service: "application.app.comet" })).toBe(false)
})

async function reloadWith(launchctl: string) {
  const home = tempFolder("reload"), socket = join(home, ".comet", "run", "core.sock"), calls = join(home, "calls"), core = join(home, "core.sh"), fake = join(home, "launchctl")
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true })
  writeFileSync(launchAgentPath(home), "an older plist")
  writeFileSync(calls, "")
  writeFileSync(fake, `#!/bin/sh\necho "$@" >> ${calls}\ntried=$(grep -c bootstrap ${calls})\n${launchctl}\n`)
  writeFileSync(core, `#!/bin/sh\necho "core $@ as \${XPC_SERVICE_NAME:-nobody}" >> ${calls}\n`)
  for (const file of [fake, core]) chmodSync(file, 0o755)
  const previous = process.env.XPC_SERVICE_NAME
  process.env.XPC_SERVICE_NAME = LAUNCH_AGENT_LABEL
  try {
    await reloadOldJob(socket, { home, core: { bun: core, coreDir: home, coreArgs: ["main"] }, launchctl: fake, tries: 3 })
  } finally {
    if (previous === undefined) delete process.env.XPC_SERVICE_NAME
    else process.env.XPC_SERVICE_NAME = previous
  }
  const domain = `gui/${process.getuid!()}`, plist = launchAgentPath(home)
  expect(readFileSync(plist, "utf8")).toContain("<string>Interactive</string>")
  return {
    calls: readFileSync(calls, "utf8").trim().split("\n"),
    bootout: `bootout ${domain}/${LAUNCH_AGENT_LABEL}`, bootstrap: `bootstrap ${domain} ${plist}`, core: `core main --socket ${socket} as nobody`,
  }
}

test("loads an old job again from a new plist, and waits for the old one to end", async () => {
  const now = await reloadWith("exit 0")
  expect(now.calls).toEqual([now.bootout, now.bootstrap])
  const ending = await reloadWith('[ "$1" = bootout ] && exit 36; [ "$tried" -ge 2 ]')
  expect(ending.calls).toEqual([ending.bootout, ending.bootstrap, ending.bootstrap])
})

test("leaves the core running when launchd keeps the old job", async () => {
  const kept = await reloadWith("exit 1")
  expect(kept.calls).toEqual([kept.bootout])
})

test("starts a core without launchd when launchd never takes the new job", async () => {
  const refused = await reloadWith('[ "$1" = bootout ]')
  expect(refused.calls).toEqual([refused.bootout, refused.bootstrap, refused.bootstrap, refused.bootstrap, refused.core])
})
