import type { McpServer } from "@comet/protocol"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { errorMessage } from "../../platform/errors"
import type { ToolResult } from "./server"
import { storedAuth } from "./auth"
import { connectUpstream, McpAuthError, type ClientOptions, type UpstreamClient } from "./client"
import { importHarnessMcpConfigs, isHttpServer, loadMcpServers, mcpConfigPath, targetOf, toggleMcpServer, type McpServerEntry, type ResolvedMcpServer } from "./config"
import { memoryCredentials, type CredentialStore } from "./credentials"

export interface GatewayOptions {
  readonly autoImport?: boolean
  readonly connect?: (entry: ResolvedMcpServer["entry"], cwd: string, options?: ClientOptions) => Promise<UpstreamClient>
  readonly credentials?: CredentialStore
}

export interface McpServerState {
  readonly status: McpServer["status"]
  readonly tools: number
  readonly error?: string
}

type PoolEntry =
  | {
      readonly kind: "pending"
      readonly key: string
      readonly name: string
      readonly dir?: string
      readonly dirs: Set<string>
      readonly abort: AbortController
      readonly promise: Promise<UpstreamClient>
    }
  | {
      readonly kind: "connected"
      readonly key: string
      readonly name: string
      readonly dir?: string
      readonly dirs: Set<string>
      readonly client: UpstreamClient
    }
  | {
      readonly kind: "failed"
      readonly key: string
      readonly name: string
      readonly dir?: string
      readonly dirs: Set<string>
      readonly status: "failed" | "needs-auth"
      readonly error: string
    }

export class McpGateway {
  private readonly pool = new Map<string, PoolEntry>()
  private readonly connectUpstreamFn: (entry: ResolvedMcpServer["entry"], cwd: string, options?: ClientOptions) => Promise<UpstreamClient>
  private closed = false
  readonly credentials: CredentialStore

  constructor(options: GatewayOptions = {}) {
    this.connectUpstreamFn = options.connect ?? connectUpstream
    this.credentials = options.credentials ?? memoryCredentials()
    const autoImport = options.autoImport ?? !process.env.COMET_HOME
    if (autoImport && !existsSync(mcpConfigPath())) importHarnessMcpConfigs()
  }

  async read(dir: string, publish: (servers: McpServer[] | null) => void): Promise<void> {
    const servers = loadMcpServers(dir)
    publish(this.snapshot(dir, servers))
    const toConnect = servers.filter((server) => {
      if (!server.enabled) return false
      const existing = this.pool.get(poolKey(dir, server))
      return !existing || existing.kind === "failed"
    })
    if (!toConnect.length) return
    await Promise.all(
      toConnect.map((server) =>
        this.ensureConnected(dir, server, { retryFailed: true })
          .catch(() => undefined)
          .then(() => {
            if (!this.closed) publish(this.snapshot(dir, loadMcpServers(dir)))
          }),
      ),
    )
  }

  async toggle(dir: string, name: string, enabled: boolean, publish: (servers: McpServer[] | null) => void): Promise<void> {
    toggleMcpServer(dir, name, enabled)
    if (!enabled) {
      this.dropMatching(dir, name)
      publish(this.snapshot(dir, loadMcpServers(dir)))
      return
    }
    const servers = loadMcpServers(dir)
    publish(this.snapshot(dir, servers))
    const target = servers.find((server) => server.name === name)
    if (!target?.enabled) return
    await this.ensureConnected(dir, target, { retryFailed: true }).catch(() => undefined)
    if (!this.closed) publish(this.snapshot(dir, loadMcpServers(dir)))
  }

  // A corrupt `~/.comet/mcp.json` must not stop a session from opening. `read()` and the `mcp_*` tools still surface the error.
  enabledNames(dir: string): string[] {
    try {
      return loadMcpServers(dir)
        .filter((server) => server.enabled)
        .map((server) => server.name)
    } catch {
      return []
    }
  }

  async search(dir: string, query?: string, serverFilter?: string): Promise<string> {
    const all = loadMcpServers(dir)
    if (serverFilter) {
      const target = all.find((server) => server.name === serverFilter)
      if (!target) return `No MCP server named "${serverFilter}" is configured.`
      if (!target.enabled) return `MCP server "${serverFilter}" is disabled in Comet.`
    }

    const targets = all.filter((server) => server.enabled && (!serverFilter || server.name === serverFilter))
    if (!targets.length) return "No external MCP servers are enabled in Comet."

    await Promise.allSettled(targets.map((server) => this.ensureConnected(dir, server)))
    const terms = (query ?? "")
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)

    const sections: string[] = []
    for (const server of targets) {
      const entry = this.pool.get(poolKey(dir, server))
      if (!entry || entry.kind === "pending") {
        sections.push(`## ${server.name} (pending)`)
        continue
      }
      if (entry.kind === "failed") {
        sections.push(`## ${server.name} (${entry.status}): ${entry.error}`)
        continue
      }
      const { tools, resources } = entry.client
      const matchingTools = tools.filter((tool) => matchesTerms(terms, [server.name, tool.name, tool.description]))
      const matchingResources = resources.filter((res) => matchesTerms(terms, [server.name, res.name, res.uri, res.description ?? ""]))
      if (terms.length && !matchingTools.length && !matchingResources.length) continue

      const lines = [`## ${server.name} (${tools.length} tools${resources.length ? `, ${resources.length} resources` : ""})`]
      if (matchingTools.length) {
        for (const tool of matchingTools) {
          lines.push(`- tool \`${tool.name}\`${tool.description ? `: ${firstSentence(tool.description)}` : ""}`)
        }
      } else if (!terms.length) {
        lines.push("- (no tools)")
      }
      if (matchingResources.length) {
        for (const res of matchingResources) {
          lines.push(`- resource \`${res.uri}\` (${res.name})${res.description ? `: ${firstSentence(res.description)}` : ""}`)
        }
      }
      sections.push(lines.join("\n"))
    }

    if (!sections.length) return `No MCP tools or resources matched "${query?.trim()}".`
    sections.push("Call `mcp_describe(server, tool)` to inspect a tool's input schema before calling `mcp_call`.")
    return sections.join("\n\n")
  }

  async describe(dir: string, serverName: string, toolName: string): Promise<{ readonly server: string; readonly tool: string; readonly description: string; readonly inputSchema: Record<string, unknown> }> {
    const client = await this.requireClient(dir, serverName)
    const tool = client.tools.find((entry) => entry.name === toolName)
    if (!tool) {
      const available = client.tools.map((entry) => entry.name).join(", ")
      throw new Error(`MCP server "${serverName}" has no tool named "${toolName}".${available ? ` Available: ${available}` : ""}`)
    }
    return { server: serverName, tool: tool.name, description: tool.description, inputSchema: tool.inputSchema }
  }

  async call(dir: string, serverName: string, toolName: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const client = await this.requireClient(dir, serverName)
    return client.callTool(toolName, args, signal)
  }

  async readResource(dir: string, serverName: string, uri: string | undefined, signal: AbortSignal): Promise<string> {
    const client = await this.requireClient(dir, serverName)
    if (!uri) {
      if (!client.resources.length) return `MCP server "${serverName}" exposes no resources.`
      return client.resources
        .map((res) => `- \`${res.uri}\` (${res.name})${res.mimeType ? ` [${res.mimeType}]` : ""}${res.description ? `: ${res.description}` : ""}`)
        .join("\n")
    }
    return client.readResource(uri, signal)
  }

  // A user server runs once for every project when it has a URL, so its state does not depend on a project.
  stateOf(name: string, enabled: boolean): McpServerState {
    if (!enabled) return { status: "disabled", tools: 0 }
    const entries = [...this.pool.values()].filter((entry) => entry.name === name)
    const connected = entries.find((entry) => entry.kind === "connected")
    if (connected) return { status: "connected", tools: connected.client.tools.length }
    if (entries.some((entry) => entry.kind === "pending")) return { status: "pending", tools: 0 }
    const failed = entries.find((entry) => entry.kind === "failed")
    if (failed) return { status: failed.status, tools: 0, error: failed.error }
    return { status: "not-started", tools: 0 }
  }

  // Settings starts a server at a URL to show whether it works. A command waits for a project, which gives it its folder.
  async check(name: string, entry: McpServerEntry): Promise<boolean> {
    if (!isHttpServer(entry) || entry.enabled === false) return false
    const server: ResolvedMcpServer = { name, entry, enabled: true, scope: "user", ownProject: false, target: targetOf(entry) }
    await this.ensureConnected(homedir(), server, { retryFailed: true }).catch(() => undefined)
    return true
  }

  // Ends every connection to a server whose settings or sign-in changed, so the next use connects with the new ones.
  forget(name: string) {
    for (const [key, entry] of this.pool) {
      if (entry.name !== name) continue
      closePoolEntry(entry)
      this.pool.delete(key)
    }
  }

  close() {
    this.closed = true
    for (const entry of this.pool.values()) closePoolEntry(entry)
    this.pool.clear()
  }

  private snapshot(dir: string, servers: readonly ResolvedMcpServer[]): McpServer[] {
    return servers.map((server) => {
      const base = {
        name: server.name,
        scope: server.scope,
        ownProject: server.ownProject,
        target: server.target,
        toggleable: true,
      }
      if (!server.enabled) return { ...base, status: "disabled", tools: 0 }
      const entry = this.pool.get(poolKey(dir, server))
      if (entry?.kind === "connected") return { ...base, status: "connected", tools: entry.client.tools.length }
      if (entry?.kind === "failed") return { ...base, status: entry.status, tools: 0, error: entry.error }
      return { ...base, status: "pending", tools: 0 }
    })
  }

  private async requireClient(dir: string, serverName: string): Promise<UpstreamClient> {
    const server = loadMcpServers(dir).find((found) => found.name === serverName)
    if (!server) throw new Error(`No MCP server named "${serverName}" is configured.`)
    if (!server.enabled) throw new Error(`MCP server "${serverName}" is disabled in Comet.`)
    return this.ensureConnected(dir, server)
  }

  private async ensureConnected(dir: string, server: ResolvedMcpServer, options: { readonly retryFailed?: boolean } = {}): Promise<UpstreamClient> {
    if (this.closed) throw new Error("Comet's MCP gateway is closed.")
    const key = poolKey(dir, server)
    const existing = this.pool.get(key)
    existing?.dirs.add(dir)
    if (existing?.kind === "connected") return existing.client
    if (existing?.kind === "pending") return existing.promise
    if (existing?.kind === "failed" && !options.retryFailed) throw new Error(existing.error)

    for (const [otherKey, other] of this.pool) {
      if (otherKey !== key && other.name === server.name) this.release(otherKey, other, dir)
    }

    const scopeDir = isHttpServer(server.entry) || server.entry.cwd ? undefined : dir
    const dirs = existing ? existing.dirs : new Set([dir])
    const abort = new AbortController()
    let pending!: Extract<PoolEntry, { kind: "pending" }>
    const promise = this.connectUpstreamFn(server.entry, dir, {
      signal: abort.signal,
      ...(isHttpServer(server.entry) ? { auth: storedAuth(server.entry.url, this.credentials) } : {}),
      onClosed: (error) => {
        const current = this.pool.get(key)
        if (!this.closed && current?.kind === "connected") {
          this.pool.set(key, { kind: "failed", key, name: server.name, dir: scopeDir, dirs: current.dirs, status: "failed", error: errorMessage(error) })
        }
      },
    }).then(
      (client) => {
        if (this.closed || this.pool.get(key) !== pending) {
          client.close()
          throw new Error(`MCP server "${server.name}" was closed before finishing startup.`)
        }
        this.pool.set(key, { kind: "connected", key, name: server.name, dir: scopeDir, dirs: pending.dirs, client })
        return client
      },
      (error) => {
        if (!this.closed && this.pool.get(key) === pending) {
          const status = error instanceof McpAuthError ? "needs-auth" : "failed"
          this.pool.set(key, { kind: "failed", key, name: server.name, dir: scopeDir, dirs: pending.dirs, status, error: errorMessage(error) })
        }
        throw error
      },
    )
    pending = { kind: "pending", key, name: server.name, dir: scopeDir, dirs, abort, promise }
    this.pool.set(key, pending)
    return promise
  }

  private dropMatching(dir: string, name: string) {
    for (const [key, entry] of this.pool) {
      if (entry.name === name) this.release(key, entry, dir)
    }
  }

  // A shared entry closes only once no project holds it, so another project's in-flight call is not aborted.
  private release(key: string, entry: PoolEntry, dir: string) {
    if (entry.dir ? entry.dir !== dir : !entry.dirs.has(dir)) return
    entry.dirs.delete(dir)
    if (!entry.dir && entry.dirs.size) return
    closePoolEntry(entry)
    this.pool.delete(key)
  }
}

function poolKey(dir: string, server: ResolvedMcpServer): string {
  const { enabled: _, ...stable } = server.entry
  const configKey = JSON.stringify(stable)
  if (isHttpServer(server.entry) || server.entry.cwd) return `shared:${server.name}\0${configKey}`
  return `dir:${dir}\0${server.name}\0${configKey}`
}

function closePoolEntry(entry: PoolEntry) {
  if (entry.kind === "pending") entry.abort.abort()
  else if (entry.kind === "connected") entry.client.close()
}

const matchesTerms = (terms: readonly string[], fields: readonly string[]) => {
  if (!terms.length) return true
  const haystack = fields.join(" ").toLowerCase()
  return terms.every((term) => haystack.includes(term))
}

const firstSentence = (text: string) => {
  const single = text.replace(/\s+/g, " ").trim()
  return single.length > 140 ? `${single.slice(0, 137)}...` : single
}
