import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, type CoreMessage, type Welcome } from "@comet/protocol"
import { closeSync, existsSync, mkdirSync, openSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { CORE_ARGS, CORE_ROOT } from "./core-files"
import { writeFileAtomic } from "./data-files"
import { spawn, spawnSync } from "./environment"
import { errorMessage } from "./errors"
import { defaultSocketPath, probeUnixSocket, serviceSocketPath } from "./socket"

export const LAUNCH_AGENT_LABEL = "app.comet.core"
const POLL_MS = 50
const CLI_VERSION = "cli"
const EXIT_RESTART = 75
const LAUNCHCTL = "/bin/launchctl"
// A core that gives up waiting serves, and a late helper would then end it with its turns. On a busy Mac the old job slows the helper too.
const RELOAD_WAIT_MS = 15_000
// launchd gives a job 5 seconds to end.
const RELOAD_TRIES = 25
// The job passes this to the core. A core launchd started without it runs under a job loaded from an older plist.
const APP_PRIORITY = "--app-priority"
// Runs apart from the core that starts it, since the bootout ends that core. 36 means that the job is still ending.
// launchd refuses the job until the old one is gone, so bootstrap runs again. kickstart cannot tell, since it succeeds for a job that is ending.
// If launchd never takes the job, the core starts without it. That core exits if another one has the socket.
const RELOAD_JOB = `
launchctl=$1 target=$2 domain=$3 plist=$4 tries=$5
shift 5
"$launchctl" bootout "$target"
case $? in 0 | 36) ;; *) exit 1 ;; esac
while [ $tries -gt 0 ]; do
  "$launchctl" bootstrap "$domain" "$plist" 2> /dev/null && exit
  tries=$((tries - 1))
  /bin/sleep 0.2
done
exec "$@"
`

export type CoreStatus = Extract<CoreMessage, { type: "core.status" }>
type OkWelcome = Extract<Welcome, { ok: true }>

export const launchAgentPath = (home = homedir()) => join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`)
export const coreLogPath = (socketPath = defaultSocketPath()) => join(dirname(socketPath), "core.log")

interface ServiceCore {
  readonly bun: string
  readonly coreDir: string
  readonly coreArgs: readonly string[]
}

const thisCore: ServiceCore = { bun: process.execPath, coreDir: CORE_ROOT, coreArgs: CORE_ARGS }

const escapeXml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;")

export function renderLaunchAgentPlist({ bun, coreDir, coreArgs, logPath }: ServiceCore & { logPath: string }): string {
  const string = (value: string) => `<string>${escapeXml(value)}</string>`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${string(LAUNCH_AGENT_LABEL)}
  <key>ProgramArguments</key>
  <array>
    ${[bun, ...coreArgs, APP_PRIORITY].map(string).join("\n    ")}
  </array>
  <key>WorkingDirectory</key>
  ${string(coreDir)}
  <!-- Without this, launchd throttles the core and every agent, terminal and build it starts. -->
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <!-- launchd restarts a core that crashed or exits to restart, and leaves one that core.stop ended with exit 0 stopped. -->
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  ${string(logPath)}
  <key>StandardErrorPath</key>
  ${string(logPath)}
</dict>
</plist>
`
}

export function writeLaunchAgent({ plistPath, logPath, core = thisCore }: { plistPath: string; logPath: string; core?: ServiceCore }): void {
  // launchd opens the log before the core makes its run folder, and fails the job when the folder is missing.
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 })
  writeFileAtomic(plistPath, renderLaunchAgentPlist({ ...core, logPath }))
}

interface CoreLink {
  readonly welcome: OkWelcome
  send(message: object): void
  next(match: (message: CoreMessage) => boolean, timeoutMs: number): Promise<CoreMessage | undefined>
  readonly closed: Promise<void>
  close(): void
}

async function connect(socketPath: string, timeoutMs: number): Promise<CoreLink | undefined> {
  if (!existsSync(socketPath) || !(await probeUnixSocket(socketPath))) return undefined
  const ws = new WebSocket(`ws+unix://${socketPath}`)
  const inbox: CoreMessage[] = []
  const waiters = new Set<() => void>()
  const wake = () => { for (const waiter of [...waiters]) waiter() }
  let isClosed = false
  const closed = new Promise<void>((resolve) => ws.addEventListener("close", () => { isClosed = true; wake(); resolve() }))
  ws.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return
    inbox.push(JSON.parse(event.data) as CoreMessage)
    wake()
  })
  const next = (match: (message: CoreMessage) => boolean, ms: number) => new Promise<CoreMessage | undefined>((resolve) => {
    const check = () => {
      const at = inbox.findIndex(match)
      if (at < 0 && !isClosed) return false
      waiters.delete(check); clearTimeout(timer)
      resolve(at < 0 ? undefined : inbox.splice(at, 1)[0])
      return true
    }
    const timer = setTimeout(() => { waiters.delete(check); resolve(undefined) }, ms)
    if (!check()) waiters.add(check)
  })
  const opened = await new Promise<boolean>((resolve) => {
    let done = false
    const finish = (ok: boolean) => { if (done) return; done = true; clearTimeout(openTimer); resolve(ok) }
    const openTimer = setTimeout(() => finish(false), timeoutMs)
    ws.addEventListener("open", () => finish(true))
    ws.addEventListener("error", () => finish(false))
  })
  if (!opened) { ws.close(); return undefined }
  ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, minProtocol: MIN_PROTOCOL_VERSION, appVersion: CLI_VERSION }))
  const welcome = (await next((m) => m.type === "welcome", timeoutMs)) as Welcome | undefined
  if (!welcome) { ws.close(); return undefined }
  if (!welcome.ok) { ws.close(); throw new Error(welcome.reason) }
  return { welcome, send: (message) => ws.send(JSON.stringify(message)), next, closed, close: () => ws.close() }
}

function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs) })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return true
    if (Date.now() >= end) return false
    await Bun.sleep(POLL_MS)
  }
}

// The query's own connection counts as a client of the core. The status it returns leaves that one out.
export async function queryCoreStatus(socketPath = defaultSocketPath(), timeoutMs = 3_000): Promise<{ welcome: OkWelcome; status: CoreStatus } | undefined> {
  const link = await connect(socketPath, timeoutMs)
  if (!link) return undefined
  try {
    link.send({ type: "core.status" })
    const status = (await link.next((m) => m.type === "core.status", timeoutMs)) as CoreStatus | undefined
    return status && { welcome: link.welcome, status: { ...status, clients: Math.max(0, status.clients - 1) } }
  } finally {
    link.close()
    await waitWithTimeout(link.closed, timeoutMs)
  }
}

export async function stopCoreOverSocket(socketPath = defaultSocketPath(), options: { whenIdle?: boolean; restart?: boolean; waitMs?: number } = {}): Promise<{ stopped: boolean; draining: boolean; activeTurns: number } | undefined> {
  const waitMs = options.waitMs ?? 5_000
  const link = await connect(socketPath, waitMs)
  if (!link) return undefined
  link.send({ type: "core.stop", ...(options.whenIdle ? { whenIdle: true } : {}), ...(options.restart ? { restart: true } : {}) })
  const status = (await link.next((m) => m.type === "core.status" && m.draining, waitMs)) as CoreStatus | undefined
  const activeTurns = status?.activeTurns ?? 0
  if (options.whenIdle && activeTurns > 0) {
    link.close()
    return { stopped: false, draining: true, activeTurns }
  }
  const stopped = await waitForCoreStop(socketPath, waitMs)
  link.close()
  return { stopped, draining: status?.draining ?? false, activeTurns }
}

export async function waitForCoreStop(socketPath = defaultSocketPath(), timeoutMs = Number.POSITIVE_INFINITY): Promise<boolean> {
  // launchd may start the next core between two looks, on a socket file of its own.
  const file = () => statSync(socketPath, { throwIfNoEntry: false })?.ino, own = file()
  return until(async () => file() !== own || !(await probeUnixSocket(socketPath)), timeoutMs)
}

export async function startDetachedCore(options: { bun?: string; coreArgs: readonly string[]; cwd: string; socketPath?: string; timeoutMs?: number }): Promise<{ started: boolean; alreadyRunning: boolean }> {
  const socketPath = options.socketPath ?? defaultSocketPath()
  if (await probeUnixSocket(socketPath)) return { started: false, alreadyRunning: true }
  const logPath = coreLogPath(socketPath)
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 })
  const log = openSync(logPath, "a", 0o600)
  let child: ReturnType<typeof spawn>
  try {
    // The socket goes as an argument, so COMET_SOCKET never reaches the core and the programs it runs. Bun leaves out an undefined variable.
    child = spawn([options.bun ?? process.execPath, ...options.coreArgs, "--socket", socketPath], {
      cwd: options.cwd, stdin: "ignore", stdout: log, stderr: log, detached: true, env: { COMET_SOCKET: undefined },
    })
  } finally {
    closeSync(log)
  }
  child.unref()
  const up = await until(async () => child.exitCode !== null || (await probeUnixSocket(socketPath)), options.timeoutMs ?? 10_000)
  // A core started at the same moment by another command wins the socket, and this one exits 0.
  if (child.exitCode !== null && (await probeUnixSocket(socketPath))) return { started: false, alreadyRunning: true }
  if (!up || child.exitCode !== null) throw new Error(`Comet core did not start. Its log is ${logPath}.`)
  return { started: true, alreadyRunning: false }
}

function launchctl(...args: string[]) {
  const run = spawnSync([LAUNCHCTL, ...args], { stdout: "pipe", stderr: "pipe" })
  return { ok: run.exitCode === 0, out: `${run.stdout}${run.stderr}`.trim() }
}

const domain = () => `gui/${process.getuid!()}`

export function loadLaunchAgent(plistPath = launchAgentPath()): void {
  // bootstrap refuses a job that is loaded already, and reads the plist only at load. Unloading first picks up a changed plist.
  launchctl("bootout", `${domain()}/${LAUNCH_AGENT_LABEL}`)
  const loaded = launchctl("bootstrap", domain(), plistPath)
  if (!loaded.ok) throw new Error(`launchctl could not load ${plistPath}: ${loaded.out}`)
}

// kickstart leaves a job that runs or starts alone; bootstrap loads it only if launchd does not have it yet.
export function startLaunchAgent(plistPath = launchAgentPath()): void {
  const kickstart = () => launchctl("kickstart", `${domain()}/${LAUNCH_AGENT_LABEL}`).ok
  if (kickstart()) return
  const loaded = launchctl("bootstrap", domain(), plistPath)
  // The core that stops and the command that restarts it may load the job at the same moment. The second bootstrap fails.
  if (!loaded.ok && !kickstart()) throw new Error(`launchctl could not start ${plistPath}: ${loaded.out}`)
}

/** Whether launchd is the one to start the core on this socket. */
export const isServiceCore = (socketPath: string, home = homedir()) => socketPath === serviceSocketPath(home) && existsSync(launchAgentPath(home))

/**
 * Called by a core that has let go of its socket and must restart. Returns the code to exit with.
 * A core launchd runs comes back because it exits with a failure. A core that ran before the service was installed is not launchd's,
 * so launchd gets the job here. For its own core that does nothing.
 */
export function handOver(socketPath: string, home = homedir(), start: (plistPath: string) => void = startLaunchAgent): number {
  if (isServiceCore(socketPath, home)) {
    try { start(launchAgentPath(home)) } catch (error) { console.error(errorMessage(error)) }
  }
  return EXIT_RESTART
}

/** Whether launchd started this core from a job it loaded before the plist asked for app priority. */
export const startedByOldJob = (socketPath: string, { home = homedir(), argv = process.argv, ppid = process.ppid, service = process.env.XPC_SERVICE_NAME } = {}) =>
  isServiceCore(socketPath, home) && ppid === 1 && service === LAUNCH_AGENT_LABEL && !argv.includes(APP_PRIORITY)

/**
 * Has launchd load the job again from a new plist. launchd reads the plist only then, so a restart alone keeps the old priority.
 * It ends this core and starts the next one, so call it before the core serves. It returns only if that did not happen, and this core goes on.
 */
export async function reloadOldJob(socketPath: string, { home = homedir(), core = thisCore, launchctl = LAUNCHCTL, tries = RELOAD_TRIES } = {}): Promise<void> {
  const plistPath = launchAgentPath(home)
  try {
    writeLaunchAgent({ plistPath, logPath: coreLogPath(socketPath), core })
    const job = [launchctl, `${domain()}/${LAUNCH_AGENT_LABEL}`, domain(), plistPath, String(tries)]
    const helper = spawn(["/bin/sh", "-c", RELOAD_JOB, "sh", ...job, core.bun, ...core.coreArgs, "--socket", socketPath], {
      // The core the helper may start is not launchd's. With the job's name it would reload the job again.
      stdin: "ignore", stdout: "inherit", stderr: "inherit", detached: true, env: { XPC_SERVICE_NAME: undefined },
    })
    await waitWithTimeout(helper.exited, RELOAD_WAIT_MS)
    helper.unref()
  } catch (error) {
    console.error(`Comet core could not load its launchd job again: ${errorMessage(error)}`)
  }
}

export function unloadLaunchAgent(): void {
  launchctl("bootout", `${domain()}/${LAUNCH_AGENT_LABEL}`)
}

export async function startServiceCore(socketPath = defaultSocketPath(), plistPath = launchAgentPath(), timeoutMs = 10_000): Promise<{ started: boolean; alreadyRunning: boolean }> {
  if (await probeUnixSocket(socketPath)) return { started: false, alreadyRunning: true }
  startLaunchAgent(plistPath)
  if (!(await until(() => probeUnixSocket(socketPath), timeoutMs))) throw new Error(`Comet core did not start. Its log is ${coreLogPath(socketPath)}.`)
  return { started: true, alreadyRunning: false }
}
