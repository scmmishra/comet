import { randomBytes } from "node:crypto"
import type { CoreReady } from "@comet/protocol"
import { bundledCommand, linkCommand } from "./platform/command-line-tool"
import { errorMessage } from "./platform/errors"
import { takeLoginEnvironment } from "./platform/login-environment"
import { startCore } from "./server"

process.on("unhandledRejection", (reason) => {
  console.error(`Unhandled rejection in Comet core: ${errorMessage(reason)}`)
})

const environment = takeLoginEnvironment(undefined, 2_000)
const token = randomBytes(24).toString("hex")
const core = startCore({ token })
await environment.ready
console.log(JSON.stringify({ port: core.port, token } satisfies CoreReady))

setTimeout(() => {
  const command = bundledCommand()
  if (!command) return
  try { linkCommand(command) } catch (error) { console.error(`Comet could not link the comet command: ${error instanceof Error ? error.message : error}`) }
}, 0).unref()

process.stdin.on("end", () => { core.stop(); process.exit(0) })
process.stdin.resume()
