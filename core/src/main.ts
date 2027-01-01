import type { CoreReady } from "@comet/protocol"
import { PUSH_RELAY } from "./desktop/push"
import { COMPILED } from "./platform/core-files"
import { bundledCommand, linkCommand } from "./platform/command-line-tool"
import { errorMessage } from "./platform/errors"
import { takeLoginEnvironment } from "./platform/login-environment"
import { drainClosedProcesses, killActiveProcessesSync } from "./platform/process"
import { LATEST_RELEASE } from "./platform/releases"
import { handOver } from "./platform/service"
import { CoreAlreadyRunningError, defaultSocketPath, prepareSocketPath, socketPathFromArgs, writeCoreMeta } from "./platform/socket"
import { CORE_VERSION, startCore, type CoreServer } from "./server"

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
async function shutdown(restart = false, exitCode = 0) {
  if (shuttingDown) return
  shuttingDown = true
  try {
    core?.stop()
  } catch (error) {
    console.error(`Comet could not stop cleanly: ${errorMessage(error)}`)
  } finally {
    try {
      await drainClosedProcesses(2_500)
    } catch (error) {
      console.error(`Comet could not drain closing processes: ${errorMessage(error)}`)
    }
    process.exit(restart ? handOver(socket) : exitCode)
  }
}

const remoteBind = process.env.COMET_REMOTE_BIND?.split(",").map((s) => s.trim()).filter(Boolean)
const remote = remoteBind?.length ? { bindAddresses: remoteBind } : undefined

// A core run from the repo has the version of the checkout, so a release is no update for it.
const releaseUrl = process.env.COMET_RELEASE_URL ?? (COMPILED ? LATEST_RELEASE : undefined)
const pushUrl = process.env.COMET_PUSH_URL ?? (COMPILED ? PUSH_RELAY : undefined)

const startedAt = Date.now()
core = startCore({ unix: socket, onShutdown: shutdown, ...(remote ? { remote } : {}), ...(releaseUrl ? { releases: { url: releaseUrl } } : {}), ...(pushUrl ? { push: { url: pushUrl } } : {}) })
writeCoreMeta(socket, { pid: process.pid, socket, version: CORE_VERSION, startedAt })
process.on("SIGTERM", () => void shutdown())
process.on("SIGINT", () => void shutdown())
process.on("uncaughtException", (error) => {
  console.error(`Uncaught exception in Comet core: ${errorMessage(error)}`)
  void shutdown(false, 1)
})
process.on("exit", () => killActiveProcessesSync())
console.log(JSON.stringify({ socket, pid: process.pid } satisfies CoreReady))

setTimeout(() => {
  const command = bundledCommand()
  if (!command) return
  try { linkCommand(command) } catch (error) { console.error(`Comet could not link the comet command: ${error instanceof Error ? error.message : error}`) }
}, 0).unref()

// A core the app spawns as its child passes --stdin-exit, so it ends with the app. A standalone core outlives its stdin.
if (process.argv.includes("--stdin-exit")) {
  process.stdin.on("end", () => void shutdown())
  process.stdin.resume()
}
