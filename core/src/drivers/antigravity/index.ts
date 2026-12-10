import type { AgentVersion } from "@comet/protocol"
import { mkdirSync } from "node:fs"
import { spawn } from "../../platform/environment"
import type { Driver, DriverHost } from "../../engine/driver"
import { AntigravitySession, antigravityHooks } from "./session"
import type { Process } from "../../platform/process"
import { modelsPath, signInFolder } from "./home"
import { installRuntime } from "./install"
import { hasSignIn } from "./keychain"
import { ModelCache } from "./models"
import { checkForUpdate } from "./release"
import { removeSessionFiles } from "./session-files"
import { askPathRuntime, launchAntigravity, missingProblem, resolveRuntime, SIGN_IN_PROBLEM } from "./runtime"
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
export function antigravityAgent(host: DriverHost, options: AntigravityOptions = {}): Driver {
  const models = new ModelCache(modelsPath)
  const hooks = antigravityHooks(host, models)
  const check = options.checkForUpdate ?? ((installed: string, updatable: boolean) => checkForUpdate(installed, updatable))
  const signedIn = options.hasSignIn ?? hasSignIn
  const usage = new Usage(host.publish)
  /** The process of a sign-in that runs, which closing Comet ends. */
  let signingIn: Process | undefined
  return {
    id: "antigravity",
    name: "Antigravity",
    // agy reads a prompt sent mid-turn as a steer from 1.5.0, and Engine + LoopStore provide rename, rewind, Git-checkpoint restore-files, and fork.
    features: ["steer", "rewind", "restore-files", "fork", "rename", "delete", "install", "sign-in", "mcp", "slash-commands"],
    builtinCommands: [
      { name: "compact", description: "Compact the conversation context", builtin: true, ownProject: false, group: "Antigravity" },
    ],
    drawsVisuals: true,
    escapesMidPromptSlashCommands: true,
    threads: {
      list: async (dir) => host.mirror?.list("antigravity", dir) ?? [],
      history: async (_dir, threadId) => host.mirror?.history("antigravity", threadId) ?? [],
      context: async () => undefined,
      delete: async (_dir, threadId) => {
        host.mirror?.delete("antigravity", threadId)
        await removeSessionFiles(threadId)
      },
    },

    /** Reads the install and whether the keychain holds the agent's sign-in, then asks Google for a newer release of the CLI that runs. */
    async inspect() {
      const [, isSignedIn] = await Promise.all([askPathRuntime(), signedIn()])
      const runtime = resolveRuntime()
      if (!runtime) return host.publish({ state: "missing", problem: missingProblem() })
      // Comet updates only its own install.
      const installed = runtime.version
      const updatable = !!runtime.own
      const version = { ...(installed ? { installed } : {}), updateAvailable: false, updatable }
      if (!isSignedIn) host.publish({ state: "signed-out", problem: SIGN_IN_PROBLEM, version })
      else host.publish({ state: "ready", problem: undefined, version, models: models.options() })
      if (installed) void check(installed, updatable).then((checked) => host.publish({ version: checked }))
    },

    refreshUsage: () => usage.refresh(),

    open: (dir, emit, options) => new AntigravitySession(dir, emit, options, hooks, host.presenter),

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
        const learnModes = (modes: readonly string[]) => hooks.learnModes?.(modes)
        await signInWithGoogle(signingIn, { connect: hooks.connect, cwd: signInFolder(), open, learn: hooks.learn, learnModes, hint: (problem) => host.publish({ problem }), signal })
      } finally {
        signingIn = undefined
      }
    },

    close() {
      signingIn?.close()
    },
  }
}
