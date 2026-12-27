import type { AgentVersion } from "@comet/protocol"
import { mkdirSync } from "node:fs"
import type { Driver, DriverHost } from "../../engine/driver"
import { openUrl } from "../../platform/environment"
import type { Process } from "../../platform/process"
import { removeSessionFiles } from "./brain"
import { commandsPath, modelsPath, signInFolder } from "./home"
import { ModelCache } from "./models"
import { askPathRuntime, checkForUpdate, hasSignIn, installRuntime, launchAntigravity, missingProblem, resolveRuntime, SIGN_IN_PROBLEM, signInWithGoogle, Usage } from "./runtime"
import { AntigravitySession, antigravityHooks, type AntigravityHooks } from "./session"
import { CommandCache } from "./skills"

export function antigravityAgent(host: DriverHost, options: { readonly checkForUpdate?: (installed: string, updatable: boolean) => Promise<AgentVersion>; readonly hasSignIn?: () => Promise<boolean> } = {}): Driver {
  const models = new ModelCache(modelsPath), commands = new CommandCache(commandsPath), usage = new Usage(host.publish)
  // agy writes to its files until it exits, so they go only after that.
  const exits = new Map<string, Promise<unknown>>()
  const hooks: AntigravityHooks = {
    ...antigravityHooks(host, models, usage, commands),
    exiting: (sessionId, exited) => { exits.set(sessionId, exited); void exited.finally(() => { if (exits.get(sessionId) === exited) exits.delete(sessionId) }) },
  }
  const check = options.checkForUpdate ?? ((installed, updatable) => checkForUpdate(installed, updatable))
  const signedIn = options.hasSignIn ?? hasSignIn
  let signingIn: Process | undefined
  return {
    id: "antigravity", name: "Antigravity", drawsVisuals: true, escapesMidPromptSlashCommands: true,
    features: ["steer", "rewind", "restore-files", "fork", "rename", "delete", "install", "sign-in", "mcp", "slash-commands"],
    threads: {
      list: async (dir) => host.mirror?.list("antigravity", dir) ?? [],
      history: async (_dir, threadId) => host.mirror?.history("antigravity", threadId) ?? [],
      context: async () => undefined,
      delete: async (_dir, sessionId) => { await exits.get(sessionId); await removeSessionFiles(sessionId) },
    },
    commands: (dir) => commands.of(dir),
    refreshUsage: () => usage.refresh(),
    open: (dir, emit, cfg) => new AntigravitySession(dir, emit, cfg, hooks, host.presenter),
    install: (signal) => installRuntime({ signal }),
    update: () => installRuntime(),
    close: () => signingIn?.close(),
    async inspect() {
      const [, isSignedIn] = await Promise.all([askPathRuntime(), signedIn()])
      const runtime = resolveRuntime()
      if (!runtime) return host.publish({ state: "missing", problem: missingProblem() })
      const installed = runtime.version, updatable = !!runtime.own, version = { ...(installed ? { installed } : {}), updateAvailable: false, updatable }
      if (!isSignedIn) { usage.clear(); host.publish({ state: "signed-out", problem: SIGN_IN_PROBLEM, version }) }
      else host.publish({ state: "ready", problem: undefined, version, models: models.options() })
      if (installed) void check(installed, updatable).then((checked) => host.publish({ version: checked }))
    },
    async signIn(signal) {
      mkdirSync(signInFolder(), { recursive: true })
      signingIn = launchAntigravity(signInFolder())
      try {
        await signInWithGoogle(signingIn, {
          connect: hooks.connect, cwd: signInFolder(), open: (link) => { openUrl(link); host.publish({ signInLink: link }) },
          learn: hooks.learn, learnModes: (modes) => hooks.learnModes?.(modes), hint: (problem) => host.publish({ problem }), signal,
        })
      } finally { signingIn = undefined }
    },
  }
}
