import type { AgentVersion } from "@comet/protocol"
import { mkdirSync } from "node:fs"
import { spawn } from "../../platform/environment"
import type { Driver, DriverHost } from "../../engine/driver"
import { CommandCache } from "./commands"
import { AntigravitySession, antigravityHooks } from "./session"
import type { Process } from "../../platform/process"
import { commandsPath, modelsPath, signInFolder } from "./home"
import { installRuntime } from "./install"
import { hasSignIn } from "./keychain"
import { ModelCache } from "./models"
import { checkForUpdate } from "./release"
import { removeSessionFiles } from "./session-files"
import { askPathRuntime, launchAntigravity, missingProblem, resolveRuntime, SIGN_IN_PROBLEM } from "./runtime"
import { signInWithGoogle } from "./sign-in"
import { Usage } from "./usage"

interface AntigravityOptions {
  readonly checkForUpdate?: (installed: string, updatable: boolean) => Promise<AgentVersion>
  readonly hasSignIn?: () => Promise<boolean>
}

export function antigravityAgent(host: DriverHost, options: AntigravityOptions = {}): Driver {
  const models = new ModelCache(modelsPath)
  const commands = new CommandCache(commandsPath)
  const hooks = antigravityHooks(host, models, commands)
  const check = options.checkForUpdate ?? ((installed: string, updatable: boolean) => checkForUpdate(installed, updatable))
  const signedIn = options.hasSignIn ?? hasSignIn
  const usage = new Usage(host.publish)
  let signingIn: Process | undefined
  return {
    id: "antigravity",
    name: "Antigravity",
    features: ["steer", "rewind", "restore-files", "fork", "rename", "delete", "install", "sign-in", "mcp", "slash-commands"],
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
    commands: async (dir) => commands.of(dir),

    async inspect() {
      const [, isSignedIn] = await Promise.all([askPathRuntime(), signedIn()])
      const runtime = resolveRuntime()
      if (!runtime) return host.publish({ state: "missing", problem: missingProblem() })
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
