import type { AgentId, CoreMessage } from "@comet/protocol"
import type { Driver, DriverHost } from "./driver"
import { MOVE_TO_WORKTREE } from "./git/move-tool"
import { finishRemovals, unfinishedRemovals } from "./git/removals"
import { keychainCredentials, memoryCredentials } from "./mcp/credentials"
import { McpGateway } from "./mcp/gateway"
import { MCP_CALL, MCP_DESCRIBE, MCP_READ_RESOURCE, MCP_SEARCH } from "./mcp/meta-tools"
import { ToolRegistry } from "./mcp/registry"
import { ToolSessions } from "./mcp/sessions"
import type { CometTool } from "./mcp/tool"
import { Agents, type AgentSettings } from "./registry"
import { LoopStore, loopDbPath } from "./store"

export const ENGINE_TOOLS: readonly CometTool[] = [MCP_SEARCH, MCP_DESCRIBE, MCP_CALL, MCP_READ_RESOURCE, MOVE_TO_WORKTREE]
export interface EngineOptions { readonly makers?: Partial<Record<AgentId, (host: DriverHost) => Driver>>; readonly tools?: readonly CometTool[]; readonly legacyAntigravityDir?: string; readonly modelsChanged?: () => void }

export class Engine {
  readonly store: LoopStore
  readonly agents: Agents
  readonly mcp: McpGateway
  readonly toolRegistry: ToolRegistry
  readonly tools: ToolSessions
  private toolsUrl = ""
  private closed = false
  private sweepTimer?: ReturnType<typeof setTimeout>

  constructor(broadcast: (message: CoreMessage) => void, settings: AgentSettings, options: EngineOptions = {}) {
    this.store = new LoopStore(loopDbPath())
    if (options.legacyAntigravityDir) this.store.importLegacyAntigravityThreads(options.legacyAntigravityDir)
    const removals = unfinishedRemovals()
    // Defer unreferenced blob GC and unfinished removals past startup so they never compete with WS bind and active-tab hydration.
    this.sweepTimer = setTimeout(() => { this.sweepTimer = undefined; if (this.closed) return; void this.store.sweepBlobs().catch(() => undefined); void finishRemovals(removals) }, 5_000)
    this.sweepTimer.unref()
    this.toolRegistry = new ToolRegistry([...ENGINE_TOOLS, ...(options.tools ?? [])])
    this.agents = new Agents(broadcast, settings, options.makers, { store: this.store, presenter: this.toolRegistry, modelsChanged: options.modelsChanged })
    // A Comet with its own COMET_HOME, as in tests, keeps sign-ins in memory and leaves the Keychain alone.
    this.mcp = new McpGateway({ autoImport: !process.env.COMET_HOME, credentials: process.env.COMET_HOME ? memoryCredentials() : keychainCredentials() })
    this.tools = new ToolSessions(() => this.toolsUrl, this.toolRegistry)
  }

  registerTools(...tools: readonly CometTool[]) { this.toolRegistry.register(...tools) }
  setToolsUrl(url: string) { this.toolsUrl = url }

  close() {
    if (this.closed) return
    this.closed = true
    if (this.sweepTimer) { clearTimeout(this.sweepTimer); this.sweepTimer = undefined }
    this.agents.close()
    this.mcp.close()
    this.store.close()
  }
}

export const createEngine = (broadcast: (message: CoreMessage) => void, settings: AgentSettings, options: EngineOptions = {}) => new Engine(broadcast, settings, options)
