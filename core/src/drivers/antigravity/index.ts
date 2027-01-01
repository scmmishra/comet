import type { AgentVersion } from "@comet/protocol"
import { mkdirSync } from "node:fs"
import type { Driver, DriverHost } from "../../engine/driver"
import { openUrl } from "../../platform/environment"
import type { Process } from "../../platform/process"
import { removeSessionFiles } from "./brain"
import { commandsPath, modelsPath, signInFolder } from "./home"
import { ModelCache } from "./models"
import { askPathRuntime, checkForUpdate, hasSignIn, installRuntime, launchAntigravity, learnModels, missingProblem, resolveRuntime, SIGN_IN_PROBLEM, signInLink, signInWithGoogle, Usage, type LearnOptions } from "./runtime"
import { AntigravitySession, antigravityHooks, type AntigravityHooks } from "./session"
import { CommandCache } from "./skills"

export function antigravityAgent(host: DriverHost, options: { readonly checkForUpdate?: (installed: string, updatable: boolean) => Promise<AgentVersion>; readonly hasSignIn?: () => Promise<boolean>; readonly launch?: (dir: string) => Process } = {}): Driver {
  const models = new ModelCache(modelsPath), commands = new CommandCache(commandsPath), usage = new Usage(host.publish)
  // agy writes to its files until it exits, so they go only after that.
  const exits = new Map<string, Promise<unknown>>()
  let state: "missing" | "signed-out" | "ready" | undefined
  const baseHooks = antigravityHooks(host, models, usage, commands)
  const hooks: AntigravityHooks = {
    ...baseHooks,
    signedOut: () => { state = "signed-out"; usage.stop(); return baseHooks.signedOut() },
    exiting: (sessionId, exited) => { exits.set(sessionId, exited); void exited.finally(() => { if (exits.get(sessionId) === exited) exits.delete(sessionId) }) },
  }
  const check = options.checkForUpdate ?? ((installed, updatable) => checkForUpdate(installed, updatable))
  const signedIn = options.hasSignIn ?? hasSignIn, launch = options.launch ?? launchAntigravity
  let signingIn: Process | undefined, reading: Process | undefined, read = Promise.resolve(), holds = 0, tried = false
  const learning = (): LearnOptions => ({ connect: hooks.connect, cwd: signInFolder(), learn: hooks.learn, learnModes: (modes) => hooks.learnModes?.(modes) })
  // An agy signed in from a terminal has told Comet of no models yet. This opens no browser: if agy asks for a sign-in, it only ends.
  const readModels = async () => {
    mkdirSync(signInFolder(), { recursive: true })
    const process = (reading = launch(signInFolder()))
    try { await learnModels(process, learning(), (line) => { if (signInLink(line)) process.close() }, process.exited.then(() => { throw new Error("Antigravity exited.") })) }
    finally { reading = undefined }
  }
  const alone = async (work: () => Promise<void>) => { holds++; tried = false; reading?.close(); try { await read; await work() } finally { holds--; usage.reset() } }
  return {
    id: "antigravity", name: "Antigravity", drawsVisuals: true, escapesMidPromptSlashCommands: true,
    features: ["steer", "rewind", "restore-files", "fork", "rename", "delete", "install", "sign-in", "mcp", "slash-commands"],
    threads: {
      list: async (checkouts) => checkouts.flatMap((dir) => host.mirror?.list("antigravity", dir) ?? []),
      history: async (_dir, threadId) => host.mirror?.history("antigravity", threadId) ?? [],
      context: async () => undefined,
      delete: async (_dir, sessionId) => { await exits.get(sessionId); await removeSessionFiles(sessionId) },
    },
    commands: (dir) => commands.of(dir),
    refreshUsage: async () => { if (state !== "missing") await usage.refresh() },
    open: (dir, emit, cfg) => new AntigravitySession(dir, emit, cfg, hooks, host.presenter),
    install: (signal) => alone(() => installRuntime({ signal })),
    update: () => alone(() => installRuntime()),
    close: () => { holds++; reading?.close(); signingIn?.close() },
    async inspect() {
      const [, isSignedIn] = await Promise.all([askPathRuntime(), signedIn()])
      const runtime = resolveRuntime()
      if (!runtime) { state = "missing"; usage.clear(); return host.publish({ state: "missing", problem: missingProblem() }) }
      const installed = runtime.version, updatable = !!runtime.own, version = { ...(installed ? { installed } : {}), updateAvailable: false, updatable }
      if (!isSignedIn) { const wasReady = state === "ready"; state = "signed-out"; tried = false; if (wasReady) usage.stop(); else usage.clear(); host.publish({ state: "signed-out", problem: SIGN_IN_PROBLEM, version }) }
      else {
        state = "ready"
        usage.reset()
        host.publish({ state: "ready", problem: undefined, version, models: models.options() })
        // One try is enough, since agy may refuse, until a sign-in, an install or an update.
        if (!models.complete && !tried && !reading && !holds) { tried = true; read = readModels().catch(() => undefined) }
      }
      if (installed) void check(installed, updatable).then((checked) => host.publish({ version: checked }))
    },
    signIn: (signal) => alone(async () => {
      mkdirSync(signInFolder(), { recursive: true })
      signingIn = launch(signInFolder())
      try { await signInWithGoogle(signingIn, { ...learning(), open: (link) => { openUrl(link); host.publish({ signInLink: link }) }, hint: (problem) => host.publish({ problem }), signal }) }
      finally { signingIn = undefined }
    }),
  }
}
