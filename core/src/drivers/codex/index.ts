import type { AgentVersion, Skill } from "@comet/protocol"
import { spawn } from "../../platform/environment"
import type { Driver, DriverHost, Emit, DriverSessionConfig } from "../../engine/driver"
import { codexAccount, signInWithChatGpt } from "./account"
import { CodexMissing } from "./executable"
import { ModelCatalog, modelOptions } from "./models"
import type { AccountRead, CodexConfigRead, CodexModel } from "./protocol"
import { AppServer, launchCodex, type Launch } from "./server"
import { CodexSession } from "./session"
import { readSkills } from "./skills"
import { codexThreads } from "./threads"
import { Usage } from "./usage"
import { checkForUpdate } from "./version"

const SIGN_IN = "Sign in with your ChatGPT account to use its models."

const CATALOG_REFRESH_MS = 3000
// Codex lists only its skills. Comet runs /compact itself, with `thread/compact/start`.
const COMPACT: Skill = { name: "compact", description: "Compact the conversation context", builtin: true, ownProject: false, group: "Codex" }

export interface CodexOptions {
  readonly checkForUpdate?: (installed: string) => Promise<AgentVersion>
  readonly catalogRefreshMs?: number
  readonly open?: (link: string) => void
  readonly usageIntervalMs?: number
}

export function codexAgent(host: DriverHost, launch: Launch = launchCodex, options: CodexOptions = {}): Driver {
  const server = new AppServer(launch, host.coreVersion)
  const catalog = new ModelCatalog(server)
  const usage = new Usage(server, (reading) => host.publish({ usage: reading }), options.usageIntervalMs)
  let inspectedState: "missing" | "signed-out" | "ready" | undefined
  const openLink = options.open ?? ((link: string) => void spawn(["open", link]))
  const check = options.checkForUpdate ?? ((installed: string) => checkForUpdate(installed))
  const listModels = async (models: Promise<readonly CodexModel[]>) => {
    const config = server.request<CodexConfigRead>("config/read", { includeLayers: false }).then((read) => read.config, () => undefined)
    return modelOptions(await models, await config)
  }
  let refresh: ReturnType<typeof setTimeout> | undefined
  const refreshCatalog = () => {
    refresh ??= setTimeout(() => void listModels(catalog.read()).then((models) => host.publish({ models }), () => undefined), options.catalogRefreshMs ?? CATALOG_REFRESH_MS)
  }
  return {
    id: "codex",
    name: "Codex",
    features: ["steer", "rewind", "live-rewind", "restore-files", "fork", "rename", "delete", "mcp", "slash-commands", "structured-output", "sign-in", "stop-subagents"],
    movesThreads: true,
    drawsVisuals: true,
    threads: codexThreads(server, host.presenter),
    async commands(dir) {
      const skills = await readSkills(server, dir)
      return skills && [COMPACT, ...skills]
    },

    async inspect() {
      let installed: string | undefined
      try {
        installed = await server.version()
      } catch (error) {
        if (error instanceof CodexMissing) {
          inspectedState = "missing"
          return host.publish({ state: "missing", problem: error.message })
        }
        throw error
      }
      host.publish({ version: { installed, updateAvailable: false, updatable: false } })
      if (installed) void check(installed).then((version) => host.publish({ version }))
      const { account, requiresOpenaiAuth } = await server.request<AccountRead>("account/read", { refreshToken: false })
      const found = codexAccount(account)
      const ready = !!found || !requiresOpenaiAuth
      if (!ready) {
        inspectedState = "signed-out"
        usage.clear()
        return host.publish({ state: "signed-out", problem: SIGN_IN, account: found })
      }
      inspectedState = "ready"
      const models = await listModels(catalog.read())
      host.publish({ state: "ready", problem: undefined, account: found, models })
      refreshCatalog()
    },

    refreshUsage: async () => {
      if (inspectedState === "missing" || inspectedState === "signed-out") return
      await usage.refresh()
    },

    signIn: (signal) =>
      signInWithChatGpt(server, {
        open: (link) => {
          openLink(link)
          host.publish({ signInLink: link })
        },
        signal,
      }),

    open: (dir: string, emit: Emit, options: DriverSessionConfig) => new CodexSession(dir, emit, options, server, catalog, host.presenter),

    close() {
      clearTimeout(refresh)
      server.close()
    },
  }
}
