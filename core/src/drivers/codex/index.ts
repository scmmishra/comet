import type { AgentVersion } from "@comet/protocol"
import { spawn } from "../../platform/environment"
import type { Driver, DriverHost, Emit, DriverSessionConfig } from "../../engine/driver"
import { codexAccount, signInWithChatGpt } from "./account"
import { CodexMissing } from "./executable"
import { ModelCatalog, modelOptions } from "./models"
import type { AccountRead, CodexConfigRead, CodexModel } from "./protocol"
import { AppServer, launchCodex, type Launch } from "./server"
import { CodexSession } from "./session"
import { codexThreads } from "./threads"
import { Usage } from "./usage"
import { checkForUpdate } from "./version"

/** Codex keeps its own login, which Comet can start. Comet uses whatever account Codex has. */
const SIGN_IN = "Sign in with your ChatGPT account to use its models."

/**
 * How long after its first look Comet reads the models again. Codex refreshes its catalog online once it
 * starts, and lists the one an earlier run kept until then, as T3 Code found. T3 Code waits up to this long.
 */
const CATALOG_REFRESH_MS = 3000

export interface CodexOptions {
  /** A test's, in place of npm. */
  readonly checkForUpdate?: (installed: string) => Promise<AgentVersion>
  /** A test's, in place of `CATALOG_REFRESH_MS`. */
  readonly catalogRefreshMs?: number
  /** A test's, in place of the browser. */
  readonly open?: (link: string) => void
  /** A test's, in place of the default 60s usage throttle interval. */
  readonly usageIntervalMs?: number
}

/**
 * OpenAI's Codex, run through its app-server. Comet runs the `codex` installed on this Mac, so it uses the
 * account and the settings Codex already has in `~/.codex`. One app-server serves every Codex tab, the
 * thread list, Settings and the project's MCP servers and skills. It starts on the first need and ends with Comet. `launch` lets a test play the app-server.
 */
export function codexAgent(host: DriverHost, launch: Launch = launchCodex, options: CodexOptions = {}): Driver {
  const server = new AppServer(launch, host.coreVersion)
  const catalog = new ModelCatalog(server)
  const usage = new Usage(server, (reading) => host.publish({ usage: reading }), options.usageIntervalMs)
  let inspectedState: "missing" | "signed-out" | "ready" | undefined
  const openLink = options.open ?? ((link: string) => void spawn(["open", link]))
  const check = options.checkForUpdate ?? ((installed: string) => checkForUpdate(installed))
  /**
   * The models as Settings lists them. Settings lists them for every project, so Default is described from
   * the user's config, not a project's. A config Comet cannot read leaves Default on the catalog's default.
   */
  const listModels = async (models: Promise<readonly CodexModel[]>) => {
    const config = server.request<CodexConfigRead>("config/read", { includeLayers: false }).then((read) => read.config, () => undefined)
    return modelOptions(await models, await config)
  }
  let refresh: ReturnType<typeof setTimeout> | undefined
  /** Reads the models again once, a while after the first read, and lists them if the read works. */
  const refreshCatalog = () => {
    refresh ??= setTimeout(() => void listModels(catalog.read()).then((models) => host.publish({ models }), () => undefined), options.catalogRefreshMs ?? CATALOG_REFRESH_MS)
  }
  return {
    id: "codex",
    name: "Codex",
    features: ["steer", "rewind", "live-rewind", "restore-files", "fork", "rename", "delete", "mcp", "slash-commands", "structured-output", "sign-in", "stop-subagents"],
    builtinCommands: [
      { name: "compact", description: "Compact the conversation context", builtin: true, ownProject: false, group: "Codex" },
    ],
    // Codex resumes a thread in whatever folder it is given.
    movesThreads: true,
    drawsVisuals: true,
    threads: codexThreads(server, host.presenter),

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
      // A config that sends Codex to another model provider, with its own key, needs no account.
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
