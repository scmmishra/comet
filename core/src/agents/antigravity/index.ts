import type { AgentVersion } from "@comet/protocol"
import { mkdirSync } from "node:fs"
import { spawn } from "../../environment"
import type { Agent, AgentHost } from "../agent"
import { AcpSession } from "../acp/session"
import type { AvailableCommand } from "../acp/protocol"
import { AcpThreadStore } from "../acp/thread-record"
import type { Process } from "../process"
import { CommandCache } from "./commands"
import { antigravityFlavor, launchAntigravity, missingProblem, SIGN_IN_PROBLEM } from "./flavor"
import { commandsPath, modelsPath, signInFolder, threadsFolder } from "./home"
import { installRuntime } from "./install"
import { hasSignIn } from "./keychain"
import { ModelCache } from "./models"
import { checkForUpdate } from "./release"
import { removeSessionFiles } from "./session-files"
import { askPathRuntime, resolveRuntime } from "./runtime"
import { signInWithGoogle } from "./sign-in"
import { Usage } from "./usage"

interface AntigravityOptions {
  /** A test's, in place of Google's release channel. */
  readonly checkForUpdate?: (installed: string, updatable: boolean) => Promise<AgentVersion>
  /** A test's, in place of the keychain. */
  readonly hasSignIn?: () => Promise<boolean>
}

/**
 * Google Antigravity, run as the ACP server of Google's `agy` CLI, not the Antigravity app. Comet runs the
 * user's own `agy` when it is a version Comet runs, else installs the CLI itself and updates it. The user signs
 * in with their Google account, so their Google AI plan is used.
 */
export function antigravityAgent(host: AgentHost, options: AntigravityOptions = {}): Agent {
  const models = new ModelCache(modelsPath)
  const commands = new CommandCache(commandsPath)
  const flavor = antigravityFlavor(host, models, commands)
  const threads = new AcpThreadStore(threadsFolder, removeSessionFiles)
  const check = options.checkForUpdate ?? ((installed: string, updatable: boolean) => checkForUpdate(installed, updatable))
  const signedIn = options.hasSignIn ?? hasSignIn
  const usage = new Usage(host.publish)
  /** The process of a sign-in that runs, which closing Comet ends. */
  let signingIn: Process | undefined
  return {
    id: "antigravity",
    name: "Antigravity",
    // agy reads a prompt sent mid-turn as a steer from 1.5.0, as T3 Code found, and Comet runs none older.
    features: ["steer", "delete", "install", "sign-in", "slash-commands"],
    threads,

    commands: async (dir) => commands.of(dir),

    /** Reads the install and whether the keychain holds the agent's sign-in, then asks Google for a newer release of the CLI that runs. */
    async inspect() {
      await askPathRuntime()
      const runtime = resolveRuntime()
      if (!runtime) return host.publish({ state: "missing", problem: missingProblem() })
      // Comet updates only its own install.
      const installed = runtime.version
      const updatable = !!runtime.own
      const version = { ...(installed ? { installed } : {}), updateAvailable: false, updatable }
      if (!(await signedIn())) host.publish({ state: "signed-out", problem: SIGN_IN_PROBLEM, version })
      else host.publish({ state: "ready", problem: undefined, version, models: models.options() })
      if (installed) void check(installed, updatable).then((checked) => host.publish({ version: checked }))
    },

    refreshUsage: () => usage.refresh(),

    open: (dir, emit, options) => new AcpSession(dir, emit, options, flavor, threads),

    install: (signal) => installRuntime({ signal }),

    /** Installs the newest release. The install it replaces stays until the new one is in place. */
    update: () => installRuntime(),

    async signIn(signal) {
      mkdirSync(signInFolder(), { recursive: true })
      signingIn = launchAntigravity(signInFolder())
      try {
        const open = (link: string) => {
          void spawn(["open", link])
          host.publish({ signInLink: link })
        }
        const learnModes = (modes: readonly string[]) => flavor.learnModes?.(modes)
        const learnCommands = (dir: string, offered: readonly AvailableCommand[]) => flavor.learnCommands?.(dir, offered)
        await signInWithGoogle(signingIn, { connect: flavor.connect, cwd: signInFolder(), open, learn: flavor.learn, learnModes, learnCommands, hint: (problem) => host.publish({ problem }), signal })
      } finally {
        signingIn = undefined
      }
    },

    close() {
      signingIn?.close()
    },
  }
}
