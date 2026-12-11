import type { McpServer } from "@comet/protocol"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { errorMessage } from "../../platform/errors"
import { textStart } from "../../platform/text"
import { storedAuth } from "./auth"
import { connectUpstream, isSessionExpiredError, McpAuthError, type ClientOptions, type UpstreamClient, type UpstreamTool } from "./client"
import { importHarnessMcpConfigs, isHttpServer, loadMcpServers, mcpConfigPath, mcpEntryFingerprint, McpConfigError, targetOf, toggleMcpServer, type McpServerEntry, type ResolvedMcpServer } from "./config"
import { memoryCredentials, type CredentialStore } from "./credentials"
import type { ToolResult } from "./server"

export type GatewayOptions = { readonly autoImport?: boolean; readonly connect?: (entry: McpServerEntry, cwd: string, options?: ClientOptions) => Promise<UpstreamClient>; readonly credentials?: CredentialStore }
export type McpServerState = { readonly status: McpServer["status"]; readonly tools: readonly UpstreamTool[]; readonly error?: string }
type PoolBase = { readonly key: string; readonly name: string; readonly dir?: string; readonly dirs: Set<string> }
type PoolState = { readonly kind: "pending"; readonly abort: AbortController; readonly promise: Promise<UpstreamClient> } | { readonly kind: "connected"; readonly client: UpstreamClient } | { readonly kind: "failed"; readonly status: "failed" | "needs-auth"; readonly error: string }
type PoolEntry = PoolBase & PoolState

export class McpGateway {
  private readonly pool = new Map<string, PoolEntry>()
  private readonly connectUpstreamFn: NonNullable<GatewayOptions["connect"]>
  private closed = false
  readonly credentials: CredentialStore

  constructor(options: GatewayOptions = {}) {
    this.connectUpstreamFn = options.connect ?? connectUpstream
    this.credentials = options.credentials ?? memoryCredentials()
    if ((options.autoImport ?? !process.env.COMET_HOME) && !existsSync(mcpConfigPath())) importHarnessMcpConfigs()
  }

  async read(dir: string, publish: (servers: McpServer[] | null) => void): Promise<void> {
    const servers = loadMcpServers(dir)
    await this.connectAndPublish(dir, servers, servers.filter((s) => { const e = this.pool.get(poolKey(dir, s)); return s.enabled && (!e || e.kind === "failed") }), publish)
  }

  async toggle(dir: string, name: string, enabled: boolean, publish: (servers: McpServer[] | null) => void, fingerprint?: string): Promise<void> {
    try {
      toggleMcpServer(dir, name, enabled, fingerprint)
    } catch (error) {
      if (error instanceof McpConfigError) try { publish(this.snapshot(dir, loadMcpServers(dir))) } catch {}
      throw error
    }
    if (!enabled) this.dropMatching(dir, name)
    const servers = loadMcpServers(dir), target = enabled ? servers.find((s) => s.name === name && s.enabled) : undefined
    await this.connectAndPublish(dir, servers, target ? [target] : [], publish)
  }

  // A corrupt `~/.comet/mcp.json` must not stop a session from opening. `read()` and the `mcp_*` tools still surface the error.
  enabledNames(dir: string): string[] { try { return loadMcpServers(dir).filter((s) => s.enabled).map((s) => s.name) } catch { return [] } }

  async search(dir: string, query?: string, serverFilter?: string): Promise<string> {
    const all = loadMcpServers(dir)
    if (serverFilter) {
      const target = all.find((s) => s.name === serverFilter)
      if (!target) return `No MCP server named "${serverFilter}" is configured.`
      if (!target.enabled) return `MCP server "${serverFilter}" is disabled in Comet.`
    }
    const targets = all.filter((s) => s.enabled && (!serverFilter || s.name === serverFilter))
    if (!targets.length) return "No external MCP servers are enabled in Comet."
    await Promise.allSettled(targets.map((s) => this.ensureConnected(dir, s)))
    const terms = (query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean)
    const sections = targets.flatMap((server) => {
      const entry = this.pool.get(poolKey(dir, server))
      if (!entry || entry.kind === "pending") return [`## ${server.name} (pending)`]
      if (entry.kind === "failed") return [`## ${server.name} (${entry.status}): ${entry.error}`]
      const { tools, resources } = entry.client
      const matchedTools = tools.filter((t) => matchesTerms(terms, [server.name, t.name, t.description]))
      const matchedRes = resources.filter((r) => matchesTerms(terms, [server.name, r.name, r.uri, r.description ?? ""]))
      if (terms.length && !matchedTools.length && !matchedRes.length) return []
      return [[
        `## ${server.name} (${tools.length} tools${resources.length ? `, ${resources.length} resources` : ""})`,
        ...(matchedTools.length ? matchedTools.map((t) => `- tool \`${t.name}\`${t.description ? `: ${firstSentence(t.description)}` : ""}`) : !terms.length ? ["- (no tools)"] : []),
        ...matchedRes.map((r) => `- resource \`${r.uri}\` (${r.name})${r.description ? `: ${firstSentence(r.description)}` : ""}`),
      ].join("\n")]
    })
    return sections.length ? [...sections, "Call `mcp_describe(server, tool)` to inspect a tool's input schema before calling `mcp_call`."].join("\n\n") : `No MCP tools or resources matched "${query?.trim()}".`
  }

  async describe(dir: string, serverName: string, toolName: string): Promise<{ readonly server: string; readonly tool: string; readonly description: string; readonly inputSchema: Record<string, unknown> }> {
    const client = await this.requireClient(dir, serverName), tool = client.tools.find((e) => e.name === toolName)
    if (!tool) throw new Error(`MCP server "${serverName}" has no tool named "${toolName}".${client.tools.length ? ` Available: ${client.tools.map((e) => e.name).join(", ")}` : ""}`)
    return { server: serverName, tool: tool.name, description: tool.description, inputSchema: tool.inputSchema }
  }

  async call(dir: string, serverName: string, toolName: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const client = await this.requireClient(dir, serverName)
    try { return await client.callTool(toolName, args, signal) } catch (error) {
      if (!isSessionExpiredError(error) || signal.aborted) throw error
      this.expireClient(client, error)
      return (await this.requireClient(dir, serverName, true)).callTool(toolName, args, signal)
    }
  }

  async readResource(dir: string, serverName: string, uri: string | undefined, signal: AbortSignal): Promise<string> {
    const client = await this.requireClient(dir, serverName)
    if (!uri) return client.resources.length
      ? client.resources.map((r) => `- \`${r.uri}\` (${r.name})${r.mimeType ? ` [${r.mimeType}]` : ""}${r.description ? `: ${r.description}` : ""}`).join("\n")
      : `MCP server "${serverName}" exposes no resources.`
    try { return await client.readResource(uri, signal) } catch (error) {
      if (!isSessionExpiredError(error) || signal.aborted) throw error
      this.expireClient(client, error)
      return (await this.requireClient(dir, serverName, true)).readResource(uri, signal)
    }
  }

  // A user server runs once for every project when it has a URL, so its state does not depend on a project.
  stateOf(name: string, enabled: boolean): McpServerState {
    if (!enabled) return { status: "disabled", tools: [] }
    const entries = [...this.pool.values()].filter((e) => e.name === name)
    return entryState(entries.find((e) => e.kind === "connected") ?? entries.find((e) => e.kind === "pending") ?? entries.find((e) => e.kind === "failed"), "not-started")
  }

  // Settings starts a server outside any project. A command then runs in the home folder until its settings change or Comet quits.
  async start(name: string, entry: McpServerEntry): Promise<void> {
    if (entry.enabled !== false) await this.ensureConnected(homedir(), { name, entry, enabled: true, scope: "user", ownProject: false, target: targetOf(entry), fingerprint: mcpEntryFingerprint(entry), needsApproval: false }, { retryFailed: true }).catch(() => undefined)
  }

  // Ends every connection to a server whose settings or sign-in changed, so the next use connects with the new ones.
  forget(name: string) { this.dropMatching(undefined, name) }
  releaseProject(dir: string) { for (const [key, entry] of [...this.pool.entries()]) this.release(key, entry, dir) }
  close() { this.closed = true; for (const entry of this.pool.values()) closePoolEntry(entry); this.pool.clear() }

  private async connectAndPublish(dir: string, servers: readonly ResolvedMcpServer[], toConnect: readonly ResolvedMcpServer[], publish: (servers: McpServer[] | null) => void) {
    publish(this.snapshot(dir, servers))
    if (toConnect.length) await Promise.all(toConnect.map((s) => this.ensureConnected(dir, s, { retryFailed: true }).catch(() => undefined).then(() => { if (!this.closed) publish(this.snapshot(dir, loadMcpServers(dir))) })))
  }

  private snapshot(dir: string, servers: readonly ResolvedMcpServer[]): McpServer[] {
    return servers.map((s) => {
      const state = s.enabled ? entryState(this.pool.get(poolKey(dir, s)), "pending") : { status: "disabled" as const, tools: [] }
      const approval = s.needsApproval ? (isHttpServer(s.entry)
        ? { fingerprint: s.fingerprint, kind: "url" as const, target: s.target, ...(s.entry.headers ? { headers: s.entry.headers } : {}) }
        : { fingerprint: s.fingerprint, kind: "command" as const, target: s.target, ...(s.entry.cwd ? { cwd: s.entry.cwd } : {}), ...(s.entry.env ? { env: s.entry.env } : {}) }) : undefined
      return { name: s.name, scope: s.scope, ownProject: s.ownProject, target: s.target, toggleable: true, status: state.status, tools: state.tools.length, ...(state.error ? { error: state.error } : {}), ...(approval ? { approval } : {}) }
    })
  }

  private async requireClient(dir: string, serverName: string, retryFailed = false): Promise<UpstreamClient> {
    const server = loadMcpServers(dir).find((found) => found.name === serverName)
    if (!server) throw new Error(`No MCP server named "${serverName}" is configured.`)
    if (!server.enabled) throw new Error(`MCP server "${serverName}" is disabled in Comet.`)
    return this.ensureConnected(dir, server, { retryFailed })
  }

  private expireClient(client: UpstreamClient, error: unknown) {
    for (const [key, entry] of this.pool) {
      if (entry.kind === "connected" && entry.client === client) {
        client.close()
        this.pool.set(key, { key: entry.key, name: entry.name, ...(entry.dir ? { dir: entry.dir } : {}), dirs: entry.dirs, kind: "failed", status: "failed", error: errorMessage(error) })
      }
    }
  }

  private async ensureConnected(dir: string, server: ResolvedMcpServer, options: { readonly retryFailed?: boolean } = {}): Promise<UpstreamClient> {
    if (this.closed) throw new Error("Comet's MCP gateway is closed.")
    const key = poolKey(dir, server), existing = this.pool.get(key)
    existing?.dirs.add(dir)
    if (existing?.kind === "connected") return existing.client
    if (existing?.kind === "pending") return existing.promise
    if (existing?.kind === "failed" && !options.retryFailed) throw new Error(existing.error)
    for (const [otherKey, other] of this.pool) if (otherKey !== key && other.name === server.name) this.release(otherKey, other, dir)
    const base: PoolBase = { key, name: server.name, dir: isHttpServer(server.entry) || server.entry.cwd ? undefined : dir, dirs: existing ? existing.dirs : new Set([dir]) }
    const set = (state: PoolState, dirs = base.dirs) => this.pool.set(key, { ...base, dirs, ...state })
    const abort = new AbortController()
    let pending!: Extract<PoolEntry, { kind: "pending" }>, connectedClient: UpstreamClient | undefined
    const promise = this.connectUpstreamFn(server.entry, dir, {
      signal: abort.signal,
      ...(isHttpServer(server.entry) ? { auth: storedAuth(server.entry.url, this.credentials) } : {}),
      onClosed: (error) => {
        const cur = this.pool.get(key)
        if (!this.closed && cur?.kind === "connected" && cur.client === connectedClient) {
          set({ kind: "failed", status: error instanceof McpAuthError ? "needs-auth" : "failed", error: errorMessage(error) }, cur.dirs)
        }
      },
    }).then(
      (client) => {
        if (this.closed || this.pool.get(key) !== pending) { client.close(); throw new Error(`MCP server "${server.name}" was closed before finishing startup.`) }
        connectedClient = client
        return set({ kind: "connected", client }), client
      },
      (error) => {
        if (!this.closed && this.pool.get(key) === pending) set({ kind: "failed", status: error instanceof McpAuthError ? "needs-auth" : "failed", error: errorMessage(error) })
        throw error
      },
    )
    this.pool.set(key, (pending = { ...base, kind: "pending", abort, promise }))
    return promise
  }

  private dropMatching(dir: string | undefined, name: string) {
    for (const [key, entry] of this.pool) {
      if (entry.name !== name) continue
      if (dir !== undefined) this.release(key, entry, dir)
      else { closePoolEntry(entry); this.pool.delete(key) }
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

const entryState = (entry: PoolEntry | undefined, fallback: McpServer["status"]): McpServerState =>
  entry?.kind === "connected" ? { status: "connected", tools: entry.client.tools } : entry?.kind === "failed" ? { status: entry.status, tools: [], error: entry.error } : { status: entry?.kind === "pending" ? "pending" : fallback, tools: [] }
const poolKey = (dir: string, s: ResolvedMcpServer) => (isHttpServer(s.entry) || s.entry.cwd ? `shared:${s.name}\0${mcpEntryFingerprint(s.entry)}` : `dir:${dir}\0${s.name}\0${mcpEntryFingerprint(s.entry)}`)
const closePoolEntry = (e: PoolEntry) => (e.kind === "pending" ? e.abort.abort() : e.kind === "connected" ? e.client.close() : undefined)
const matchesTerms = (terms: readonly string[], fields: readonly string[]) => !terms.length || terms.every((t) => fields.join(" ").toLowerCase().includes(t))
const firstSentence = (text: string) => { const s = text.replace(/\s+/g, " ").trim(); return s.length > 140 ? `${textStart(s, 137)}...` : s }
