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

export type GatewayOptions = { readonly autoImport?: boolean; readonly connect?: (entry: McpServerEntry, cwd: string, options?: ClientOptions) => Promise<UpstreamClient>; readonly credentials?: CredentialStore; readonly now?: () => number; readonly searchWaitMs?: number }
/** Holds the servers of one session that is no tab's: the folder whose MCP settings apply to it, and the folder its servers work in. */
export interface McpLease { readonly settings: string; readonly dir: string }
/** The tabs of a project use the gateway as one, by the project's folder. */
export type McpUser = string | McpLease
export type McpServerState = { readonly status: McpServer["status"]; readonly tools: readonly UpstreamTool[]; readonly error?: string }
type PoolBase = { readonly key: string; readonly name: string; readonly fingerprint: string; readonly users: Set<McpUser> }
/** `searchWait` ends when a search of every server stops waiting for this start. `lastError` is why the start before it failed, if that one outlasted its wait. */
type Pending = { readonly kind: "pending"; readonly abort: AbortController; readonly promise: Promise<UpstreamClient>; readonly searchWait: Promise<void>; readonly lastError?: string }
type Failed = { readonly kind: "failed"; readonly status: "failed" | "needs-auth"; readonly error: string; readonly retryAt: number; readonly outlastedWait?: boolean }
type PoolState = Pending | { readonly kind: "connected"; readonly client: UpstreamClient } | Failed
type PoolEntry = PoolBase & PoolState

export const RETRY_WAIT_MS = 30_000
// Three servers that `npx` starts at once take 1.5 to 2.5 seconds. A shorter wait would leave them out of the first search.
export const SEARCH_WAIT_MS = 3_000

export class McpGateway {
  private readonly pool = new Map<string, PoolEntry>()
  private readonly connectUpstreamFn: NonNullable<GatewayOptions["connect"]>
  private readonly released = new WeakSet<McpLease>()
  private readonly now: () => number
  private readonly searchWaitMs: number
  private closed = false
  readonly credentials: CredentialStore

  constructor(options: GatewayOptions = {}) {
    this.connectUpstreamFn = options.connect ?? connectUpstream
    this.credentials = options.credentials ?? memoryCredentials()
    this.now = options.now ?? Date.now
    this.searchWaitMs = options.searchWaitMs ?? SEARCH_WAIT_MS
    if ((options.autoImport ?? !process.env.COMET_HOME) && !existsSync(mcpConfigPath())) importHarnessMcpConfigs()
  }

  async read(dir: string, publish: (servers: McpServer[] | null) => void): Promise<void> {
    const servers = loadMcpServers(dir)
    // The project also holds what it only shows, or a server a task started would close under it with the task.
    await this.connectAndPublish(dir, servers, servers.filter((s) => { if (!s.enabled) return false; const e = this.join(dir, s); return !e || e.kind === "failed" }), publish)
  }

  async toggle(dir: string, name: string, enabled: boolean, publish: (servers: McpServer[] | null) => void, fingerprint?: string): Promise<void> {
    try {
      toggleMcpServer(dir, name, enabled, fingerprint)
    } catch (error) {
      if (error instanceof McpConfigError) try { publish(this.snapshot(dir, loadMcpServers(dir))) } catch {}
      throw error
    }
    // The choice is the whole project's, so another checkout may hold a server it no longer has on.
    this.dropServer(name, (user, { fingerprint }) => !loadMcpServers(settingsOf(user)).some((s) => s.name === name && s.enabled && s.fingerprint === fingerprint))
    const servers = loadMcpServers(dir), target = enabled ? servers.find((s) => s.name === name && s.enabled) : undefined
    await this.connectAndPublish(dir, servers, target ? [target] : [], publish)
  }

  // A corrupt `~/.comet/mcp.json` must not stop a session from opening. `read()` and the `mcp_*` tools still surface the error.
  enabledNames(user: McpUser): string[] { try { return loadMcpServers(settingsOf(user)).filter((s) => s.enabled).map((s) => s.name) } catch { return [] } }

  async search(user: McpUser, query?: string, serverFilter?: string): Promise<string> {
    const all = loadMcpServers(settingsOf(user))
    if (serverFilter) {
      const target = all.find((s) => s.name === serverFilter)
      if (!target) return `No MCP server named "${serverFilter}" is configured.`
      if (!target.enabled) return `MCP server "${serverFilter}" is disabled in Comet.`
    }
    const targets = all.filter((s) => s.enabled && (!serverFilter || s.name === serverFilter))
    if (!targets.length) return "No external MCP servers are enabled in Comet."
    await Promise.allSettled(targets.map((s) => (serverFilter ? this.ensureConnected(user, s) : this.connectedOrWaited(user, s))))
    const terms = (query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean)
    const sections = targets.flatMap((server) => {
      const entry = this.pool.get(poolKey(folderOf(user), server))
      if (!entry || entry.kind === "pending") return [stillConnecting(server.name, entry?.lastError)]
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

  async describe(user: McpUser, serverName: string, toolName: string): Promise<{ readonly server: string; readonly tool: string; readonly description: string; readonly inputSchema: Record<string, unknown> }> {
    const client = await this.requireClient(user, serverName), tool = client.tools.find((e) => e.name === toolName)
    if (!tool) throw new Error(`MCP server "${serverName}" has no tool named "${toolName}".${client.tools.length ? ` Available: ${client.tools.map((e) => e.name).join(", ")}` : ""}`)
    return { server: serverName, tool: tool.name, description: tool.description, inputSchema: tool.inputSchema }
  }

  async call(user: McpUser, serverName: string, toolName: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    return this.withReconnect(user, serverName, signal, (client) => client.callTool(toolName, args, signal))
  }

  async readResource(user: McpUser, serverName: string, uri: string | undefined, signal: AbortSignal): Promise<string> {
    if (!uri) {
      const client = await this.requireClient(user, serverName)
      return client.resources.length
        ? client.resources.map((r) => `- \`${r.uri}\` (${r.name})${r.mimeType ? ` [${r.mimeType}]` : ""}${r.description ? `: ${r.description}` : ""}`).join("\n")
        : `MCP server "${serverName}" exposes no resources.`
    }
    return this.withReconnect(user, serverName, signal, (client) => client.readResource(uri, signal))
  }

  // A user server runs once for every project when it has a URL, so its state does not depend on a project. A project's own server of the same name is another server.
  stateOf(name: string, entry: McpServerEntry): McpServerState {
    if (entry.enabled === false) return { status: "disabled", tools: [] }
    const entries = this.entriesOf(name, mcpEntryFingerprint(entry))
    return entryState(entries.find((e) => e.kind === "connected") ?? entries.find((e) => e.kind === "pending") ?? entries.find((e) => e.kind === "failed"), "not-started")
  }

  // Goes through a project or task that already holds the server, if there is one. So a failed server starts again where it failed, and Settings does not keep it open after them. Any other starts in the home folder, and runs until its settings change or Comet quits.
  async start(name: string, entry: McpServerEntry): Promise<void> {
    if (entry.enabled === false) return
    const server: ResolvedMcpServer = { name, entry, enabled: true, scope: "user", ownProject: false, target: targetOf(entry), fingerprint: mcpEntryFingerprint(entry), needsApproval: false }
    const holders = this.entriesOf(name, server.fingerprint).flatMap((e) => [...e.users].slice(0, 1))
    await Promise.allSettled((holders.length ? holders : [homedir()]).map((user) => this.ensureConnected(user, server, { retryFailed: true })))
  }

  // Ends every connection to a server whose settings or sign-in changed, so the next use connects with the new ones.
  forget(name: string) { this.dropServer(name, () => true) }
  // A released lease takes no new server, since nothing would close it.
  release(user: McpUser) { if (typeof user !== "string") this.released.add(user); for (const entry of [...this.pool.values()]) this.drop(entry, user) }
  close() { this.closed = true; for (const entry of this.pool.values()) closePoolEntry(entry); this.pool.clear() }

  private entriesOf(name: string, fingerprint: string) { return [...this.pool.values()].filter((e) => e.name === name && e.fingerprint === fingerprint) }

  private async connectAndPublish(dir: string, servers: readonly ResolvedMcpServer[], toConnect: readonly ResolvedMcpServer[], publish: (servers: McpServer[] | null) => void) {
    publish(this.snapshot(dir, servers))
    if (toConnect.length) await Promise.all(toConnect.map((s) => this.ensureConnected(dir, s, { retryFailed: true }).catch(() => undefined).then(() => { if (!this.closed) publish(this.snapshot(dir, loadMcpServers(dir))) })))
  }

  private snapshot(dir: string, servers: readonly ResolvedMcpServer[]): McpServer[] {
    return servers.map((s) => {
      const state = s.enabled ? entryState(this.pool.get(poolKey(dir, s)), "pending") : { status: "disabled" as const, tools: [] }
      return { name: s.name, scope: s.scope, ownProject: s.ownProject, target: s.target, toggleable: true, status: state.status, tools: state.tools.length, ...(state.error ? { error: state.error } : {}), ...(s.approval ? { approval: s.approval } : {}) }
    })
  }

  private async requireClient(user: McpUser, serverName: string): Promise<UpstreamClient> {
    const server = loadMcpServers(settingsOf(user)).find((found) => found.name === serverName)
    if (!server) throw new Error(`No MCP server named "${serverName}" is configured.`)
    if (!server.enabled) throw new Error(`MCP server "${serverName}" is disabled in Comet.`)
    return this.ensureConnected(user, server)
  }

  private async withReconnect<T>(user: McpUser, serverName: string, signal: AbortSignal, run: (client: UpstreamClient) => Promise<T>): Promise<T> {
    const client = await this.requireClient(user, serverName)
    try {
      return await run(client)
    } catch (error) {
      // Only a server that no longer knows the session did not take the call. After any other error it may have done the work.
      if (!isSessionExpiredError(error) || signal.aborted) throw error
      return run(await this.requireClient(user, serverName))
    }
  }

  /** Settles once the server has connected or failed, or its search wait is over. The start itself goes on. */
  private connectedOrWaited(user: McpUser, server: ResolvedMcpServer): Promise<unknown> {
    const connected = this.ensureConnected(user, server), entry = this.pool.get(poolKey(folderOf(user), server))
    return entry?.kind === "pending" ? Promise.race([connected, entry.searchWait]) : connected
  }

  private async ensureConnected(user: McpUser, server: ResolvedMcpServer, options: { readonly retryFailed?: boolean } = {}): Promise<UpstreamClient> {
    if (this.closed) throw new Error("Comet's MCP gateway is closed.")
    if (typeof user !== "string" && this.released.has(user)) throw new Error("The session that asked for this MCP server is closed.")
    const dir = folderOf(user), key = poolKey(dir, server), existing = this.join(user, server)
    if (existing?.kind === "connected") return existing.client
    if (existing?.kind === "pending") return existing.promise
    if (existing?.kind === "failed" && !options.retryFailed && this.now() < existing.retryAt) throw new Error(existing.error)
    const base: PoolBase = { key, name: server.name, fingerprint: server.fingerprint, users: existing ? existing.users : new Set([user]) }
    const set = (state: PoolState, users = base.users) => this.pool.set(key, { ...base, users, ...state })
    const abort = new AbortController(), lastError = existing?.kind === "failed" && existing.outlastedWait ? existing.error : undefined
    // A server that outlasted the wait may be down for good, so a search does not wait for its next start.
    const startedAt = performance.now(), searchWait = Bun.sleep(lastError === undefined ? this.searchWaitMs : 0)
    let pending!: PoolBase & Pending, connectedClient: UpstreamClient | undefined, ended: Error | undefined
    // Async, since a command that does not exist or a bad URL throws at once.
    const promise = (async () => this.connectUpstreamFn(server.entry, dir, {
      signal: abort.signal,
      ...(isHttpServer(server.entry) ? { auth: storedAuth(server.entry.url, this.credentials) } : {}),
      onClosed: (error) => {
        ended = error
        const cur = this.pool.get(key)
        if (!this.closed && cur?.kind === "connected" && cur.client === connectedClient) {
          set(failure(error, this.now()), cur.users)
        }
      },
    }))().then(
      (client) => {
        if (this.closed || this.pool.get(key) !== pending) { client.close(); throw new Error(`MCP server "${server.name}" was closed before finishing startup.`) }
        if (ended) throw ended
        connectedClient = client
        return set({ kind: "connected", client }), client
      },
    ).catch((error) => {
      if (!this.closed && this.pool.get(key) === pending) set({ ...failure(error, this.now() + RETRY_WAIT_MS), outlastedWait: performance.now() - startedAt >= this.searchWaitMs })
      throw error
    })
    this.pool.set(key, (pending = { ...base, kind: "pending", abort, promise, searchWait, lastError }))
    return promise
  }

  /** Holds the server's entry for the user, if there is one, and lets go of the entries of its earlier configs. */
  private join(user: McpUser, server: ResolvedMcpServer): PoolEntry | undefined {
    const key = poolKey(folderOf(user), server), entry = this.pool.get(key)
    entry?.users.add(user)
    for (const other of [...this.pool.values()]) if (other.key !== key && other.name === server.name) this.drop(other, user)
    return entry
  }

  private dropServer(name: string, whose: (user: McpUser, entry: PoolEntry) => boolean) {
    for (const entry of [...this.pool.values()]) if (entry.name === name) for (const user of [...entry.users]) if (whose(user, entry)) this.drop(entry, user)
  }

  // An entry closes only once nobody holds it, so another user's in-flight call is not aborted.
  private drop(entry: PoolEntry, user: McpUser) {
    if (!entry.users.delete(user) || entry.users.size) return
    closePoolEntry(entry)
    this.pool.delete(entry.key)
  }
}

// Only the user can sign in, so an agent's use never retries a server that asks for it.
const failure = (error: unknown, retryAt: number): Failed => ({ kind: "failed", error: errorMessage(error), ...(error instanceof McpAuthError ? { status: "needs-auth", retryAt: Infinity } : { status: "failed", retryAt }) })
const entryState = (entry: PoolEntry | undefined, fallback: McpServer["status"]): McpServerState =>
  entry?.kind === "connected" ? { status: "connected", tools: entry.client.tools } : entry?.kind === "failed" ? { status: entry.status, tools: [], error: entry.error } : { status: entry?.kind === "pending" ? "pending" : fallback, tools: [] }
const stillConnecting = (name: string, lastError?: string) =>
  `## ${name} (still connecting)\nIts tools and resources are missing from this result, so a tool you do not see may still exist. If you need this server, call \`mcp_search\` with \`server\` set to "${name}", which waits for it.${lastError === undefined ? "" : ` The last try to connect failed: ${lastError}`}`
const settingsOf = (user: McpUser) => (typeof user === "string" ? user : user.settings)
const folderOf = (user: McpUser) => (typeof user === "string" ? user : user.dir)
const poolKey = (dir: string, s: ResolvedMcpServer) => (isHttpServer(s.entry) || s.entry.cwd ? `shared:${s.name}\0${s.fingerprint}` : `dir:${dir}\0${s.name}\0${s.fingerprint}`)
const closePoolEntry = (e: PoolEntry) => (e.kind === "pending" ? e.abort.abort() : e.kind === "connected" ? e.client.close() : undefined)
const matchesTerms = (terms: readonly string[], fields: readonly string[]) => !terms.length || terms.every((t) => fields.join(" ").toLowerCase().includes(t))
const firstSentence = (text: string) => { const s = text.replace(/\s+/g, " ").trim(); return s.length > 140 ? `${textStart(s, 137)}...` : s }
