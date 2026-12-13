import type { CoreReady } from "@comet/protocol"
import { version } from "../package.json"
import { bundledCommand, linkCommand } from "./platform/command-line-tool"
import { errorMessage } from "./platform/errors"
import { takeLoginEnvironment } from "./platform/login-environment"
import { CoreAlreadyRunningError, defaultSocketPath, prepareSocketPath, socketPathFromArgs, writeCoreMeta } from "./platform/socket"
import { startCore, type CoreServer } from "./server"

process.on("unhandledRejection", (reason) => {
  console.error(`Unhandled rejection in Comet core: ${errorMessage(reason)}`)
})

const socket = socketPathFromArgs(process.argv.slice(2)) ?? defaultSocketPath()
// Terminals, agents, commands and plugin workers inherit the core's environment. A COMET_SOCKET there would aim their `comet core` at this core.
delete process.env.COMET_SOCKET
const environment = takeLoginEnvironment(undefined, 2_000)
try {
  await prepareSocketPath(socket)
} catch (error) {
  if (!(error instanceof CoreAlreadyRunningError)) throw error
  // Another core owns the socket. Exit 0, so launchd does not restart this one.
  console.error(error.message)
  process.exit(0)
}
// Wait for the login shell's PATH before opening the socket, so the first client does not see agents as missing.
await environment.ready

let core: CoreServer | undefined
let shuttingDown = false
function shutdown(code: number) {
  if (shuttingDown) return
  shuttingDown = true
  core?.stop()
  process.exit(code)
}

const remoteBind = process.env.COMET_REMOTE_BIND?.split(",").map((s) => s.trim()).filter(Boolean)
const remotePortRaw = process.env.COMET_REMOTE_PORT?.trim()
const remotePort = remotePortRaw !== undefined && /^\d+$/.test(remotePortRaw) ? Number.parseInt(remotePortRaw, 10) : undefined
const remote = remoteBind?.length || remotePort !== undefined ? { ...(remoteBind?.length ? { bindAddresses: remoteBind } : {}), ...(remotePort !== undefined ? { port: remotePort } : {}) } : undefined

const startedAt = Date.now()
core = startCore({ unix: socket, onShutdown: () => shutdown(0), ...(remote ? { remote } : {}) })
writeCoreMeta(socket, { pid: process.pid, socket, version, startedAt })
process.on("SIGTERM", () => shutdown(0))
process.on("SIGINT", () => shutdown(0))
console.log(JSON.stringify({ socket, pid: process.pid } satisfies CoreReady))

setTimeout(() => {
  const command = bundledCommand()
  if (!command) return
  try { linkCommand(command) } catch (error) { console.error(`Comet could not link the comet command: ${error instanceof Error ? error.message : error}`) }
}, 0).unref()

// A core the app spawns as its child passes --stdin-exit, so it ends with the app. A standalone core outlives its stdin.
if (process.argv.includes("--stdin-exit")) {
  process.stdin.on("end", () => shutdown(0))
  process.stdin.resume()
}
