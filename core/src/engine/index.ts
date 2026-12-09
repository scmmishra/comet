import type { AgentId, CoreMessage } from "@comet/protocol"
import { Delegations } from "../delegate/delegations"
import { ToolSessions } from "../tools/sessions"
import type { Agent, AgentHost } from "./driver"
import { McpGateway } from "./mcp/gateway"
import { Agents, type AgentSettings } from "./registry"
import { SkillsRegistry } from "./skills/registry"
import { LoopStore, loopDbPath } from "./store"

export interface EngineOptions {
  readonly dbPath?: string
  readonly autoImportMcp?: boolean
  readonly discoverLegacySkills?: boolean
  readonly importLegacyThreads?: boolean
  readonly makers?: Partial<Record<AgentId, (host: AgentHost) => Agent>>
}

/**
 * UI-agnostic Comet agent runtime shared across Desktop, TUI, and headless clients.
 * Owns `LoopStore`, driver `Agents`, `McpGateway`, `SkillsRegistry`, `Delegations`, and `ToolSessions`.
 */
export class Engine {
  readonly store: LoopStore
  readonly agents: Agents
  readonly mcp: McpGateway
  readonly skills: SkillsRegistry
  readonly delegations: Delegations
  readonly tools: ToolSessions
  private toolsUrl = ""
  private closed = false

  constructor(
    broadcast: (message: CoreMessage) => void,
    settings: AgentSettings,
    options: EngineOptions = {},
  ) {
    const dbPath = options.dbPath ?? loopDbPath()
    this.store = new LoopStore(dbPath)
    if (options.importLegacyThreads ?? dbPath !== ":memory:") this.store.importLegacyAntigravityThreads()
    if (dbPath !== ":memory:") void this.store.sweepBlobs().catch(() => undefined)
    this.agents = new Agents(broadcast, settings, options.makers, { store: this.store })
    this.mcp = new McpGateway({ autoImport: options.autoImportMcp ?? !process.env.COMET_HOME })
    this.skills = new SkillsRegistry({ discoverLegacy: options.discoverLegacySkills ?? !process.env.COMET_HOME })
    this.delegations = new Delegations(this.agents)
    this.tools = new ToolSessions(() => this.toolsUrl)
  }

  /** Sets the loopback MCP HTTP endpoint exposed to agent sessions once the server binds. */
  setToolsUrl(url: string) {
    this.toolsUrl = url
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.agents.close()
    this.mcp.close()
    this.skills.close()
    this.store.close()
  }
}

export function createEngine(broadcast: (message: CoreMessage) => void, settings: AgentSettings, options: EngineOptions = {}): Engine {
  return new Engine(broadcast, settings, options)
}
