import { randomBytes } from "node:crypto"
import type { CoreReady } from "@comet/protocol"
import { startCore } from "./server"
import { takeLoginEnvironment } from "./platform/login-environment"
import { bundledCommand, linkCommand } from "./platform/command-line-tool"

const environment = takeLoginEnvironment(undefined, 2_000)
const token = randomBytes(24).toString("hex")
const core = startCore({ token })
await environment.ready
const ready: CoreReady = { port: core.port, token }
console.log(JSON.stringify(ready))

const linkTimer = setTimeout(() => {
  const command = bundledCommand()
  if (!command) return
  try {
    linkCommand(command)
  } catch (error) {
    console.error(`Comet could not link the comet command: ${error instanceof Error ? error.message : error}`)
  }
}, 0)
linkTimer.unref()

process.stdin.on("end", () => {
  core.stop()
  process.exit(0)
})
process.stdin.resume()
