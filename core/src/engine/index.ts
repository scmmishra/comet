import type { AgentId, CoreMessage } from "@comet/protocol"
import type { Agent, AgentHost } from "./driver"
import { MOVE_TO_WORKTREE } from "./git/move-tool"
import { McpGateway } from "./mcp/gateway"
import { MCP_CALL, MCP_DESCRIBE, MCP_READ_RESOURCE, MCP_SEARCH } from "./mcp/meta-tools"
import { ToolRegistry } from "./mcp/registry"
import { ToolSessions } from "./mcp/sessions"
import type { CometTool } from "./mcp/tool"
import { Agents, type AgentSettings } from "./registry"
import { SkillsRegistry } from "./skills/registry"
import { LOAD_SKILL } from "./skills/tool"
import { LoopStore, loopDbPath } from "./store"

export const ENGINE_TOOLS: readonly CometTool[] = [
  MCP_SEARCH,
  MCP_DESCRIBE,
  MCP_CALL,
  MCP_READ_RESOURCE,
  LOAD_SKILL,
  MOVE_TO_WORKTREE,
]

export interface EngineOptions {
  readonly dbPath?: string
  readonly autoImportMcp?: boolean
  readonly discoverLegacySkills?: boolean
  readonly importLegacyThreads?: boolean
  readonly makers?: Partial<Record<AgentId, (host: AgentHost) => Agent>>
  readonly tools?: readonly CometTool[]
}

/**
 * UI-agnostic Comet agent runtime shared across Desktop, TUI, and headless clients.
 * Owns `LoopStore`, driver `Agents`, `McpGateway`, `SkillsRegistry`, `ToolRegistry`, and `ToolSessions`.
 */
export class Engine {
  readonly store: LoopStore
  readonly agents: Agents
  readonly mcp: McpGateway
  readonly skills: SkillsRegistry
  readonly toolRegistry: ToolRegistry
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
    this.toolRegistry = new ToolRegistry([...ENGINE_TOOLS, ...(options.tools ?? [])])
    this.agents = new Agents(broadcast, settings, options.makers, { store: this.store, presenter: this.toolRegistry })
    this.mcp = new McpGateway({ autoImport: options.autoImportMcp ?? !process.env.COMET_HOME })
    this.skills = new SkillsRegistry({ discoverLegacy: options.discoverLegacySkills ?? !process.env.COMET_HOME })
    this.tools = new ToolSessions(() => this.toolsUrl, this.toolRegistry)
  }

  /** Registers additional tool descriptors and item presenters (e.g., delegate, visuals, view-pane). */
  registerTools(...tools: readonly CometTool[]) {
    this.toolRegistry.register(...tools)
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
