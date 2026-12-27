import type { AgentVersion, Skill } from "@comet/protocol"
import type { Driver, DriverHost, DriverSessionConfig, Emit } from "../../engine/driver"
import { openUrl } from "../../platform/environment"
import { codexAccount, signInWithChatGpt } from "./account"
import { ModelCatalog, modelOptions } from "./models"
import type { AccountRead, CodexConfig, CodexModel } from "./protocol"
import { checkForUpdate, CodexMissing } from "./runtime"
import { AppServer, launchCodex, type Launch } from "./server"
import { CodexSession } from "./session"
import { readSkills } from "./skills"
import { codexThreads } from "./threads"
import { Usage } from "./usage"

// Codex lists only its skills. Comet runs /compact itself, with `thread/compact/start`.
const COMPACT: Skill = { name: "compact", description: "Compact the conversation context", builtin: true, ownProject: false, group: "Codex" }
export interface CodexOptions { readonly checkForUpdate?: (installed: string) => Promise<AgentVersion>; readonly catalogRefreshMs?: number; readonly open?: (link: string) => void; readonly usageIntervalMs?: number }

export function codexAgent(host: DriverHost, launch: Launch = launchCodex, options: CodexOptions = {}): Driver {
  const server = new AppServer(launch, host.coreVersion), catalog = new ModelCatalog(server)
  const usage = new Usage(server, (reading) => host.publish({ usage: reading }), options.usageIntervalMs)
  const openLink = options.open ?? openUrl, check = options.checkForUpdate ?? checkForUpdate
  let state: "missing" | "signed-out" | "ready" | undefined, refresh: ReturnType<typeof setTimeout> | undefined
  const readConfig = (dir?: string) => server.request<{ config: CodexConfig }>("config/read", { includeLayers: false, ...(dir ? { cwd: dir } : {}) }).then((r) => r.config, () => undefined)
  const listModels = async (models: Promise<readonly CodexModel[]>) => modelOptions(...(await Promise.all([models, readConfig()])))
  return {
    id: "codex", name: "Codex", movesThreads: true, drawsVisuals: true,
    features: ["steer", "rewind", "live-rewind", "restore-files", "fork", "rename", "delete", "mcp", "slash-commands", "structured-output", "sign-in", "stop-subagents"],
    threads: codexThreads(server, host.presenter),
    commands: async (dir) => { const skills = await readSkills(server, dir); return skills && [COMPACT, ...skills] },
    async models(dir) {
      if (state !== "ready") return null
      const [list, config] = await Promise.all([catalog.get(), readConfig(dir)])
      return list.length && config ? modelOptions(list, config) : null
    },
    async inspect() {
      let installed: string | undefined
      try { installed = await server.version() } catch (error) {
        if (error instanceof CodexMissing) { state = "missing"; return host.publish({ state: "missing", problem: error.message }) }
        throw error
      }
      host.publish({ version: { installed, updateAvailable: false, updatable: false } })
      if (installed) void check(installed).then((version) => host.publish({ version }))
      const { account, requiresOpenaiAuth } = await server.request<AccountRead>("account/read", { refreshToken: false })
      const found = codexAccount(account)
      if (!found && requiresOpenaiAuth) { state = "signed-out"; usage.clear(); return host.publish({ state: "signed-out", problem: "Sign in with your ChatGPT account to use its models.", account: found }) }
      state = "ready"
      host.publish({ state: "ready", problem: undefined, account: found, models: await listModels(catalog.read()) })
      refresh ??= setTimeout(() => void listModels(catalog.read()).then((models) => host.publish({ models }), () => undefined), options.catalogRefreshMs ?? 3000)
    },
    refreshUsage: async () => { if (state !== "missing" && state !== "signed-out") await usage.refresh() },
    signIn: (signal) => signInWithChatGpt(server, { open: (link) => { openLink(link); host.publish({ signInLink: link }) }, signal }),
    open: (dir: string, emit: Emit, opts: DriverSessionConfig) => new CodexSession(dir, emit, opts, server, catalog, host.presenter),
    close() { clearTimeout(refresh); server.close() },
  }
}
