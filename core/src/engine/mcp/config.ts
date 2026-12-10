import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { cometHome, writeJsonFile } from "../../platform/data-files"
import { SERVER_NAME } from "./server"

/** A stdio-launched external MCP server configured in Comet. */
export interface StdioServerConfig {
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly enabled?: boolean
}

/** A remote Streamable-HTTP external MCP server configured in Comet. */
export interface HttpServerConfig {
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly enabled?: boolean
}

export type McpServerEntry = StdioServerConfig | HttpServerConfig

export interface ProjectMcpOverride {
  readonly mcpServers?: Readonly<Record<string, McpServerEntry>>
  readonly disabled?: readonly string[]
  /** Approved config fingerprints for read-only `<project>/.comet/mcp.json` servers (`name -> sha256`). */
  readonly approved?: Readonly<Record<string, string>>
}

export interface McpConfigFile {
  readonly mcpServers?: Readonly<Record<string, McpServerEntry>>
  readonly projects?: Readonly<Record<string, ProjectMcpOverride>>
}

export interface ResolvedMcpServer {
  readonly name: string
  readonly entry: McpServerEntry
  readonly enabled: boolean
  readonly scope: "user" | "project"
  readonly ownProject: boolean
  readonly target: string
}

export interface ImportSources {
  readonly claudeJson?: string
  readonly codexToml?: string
  readonly geminiConfigs?: readonly string[]
}

export const isHttpServer = (entry: McpServerEntry): entry is HttpServerConfig => "url" in entry && typeof entry.url === "string"

function sortedEntries(record?: Readonly<Record<string, string>>): [string, string][] {
  return record ? Object.entries(record).sort(([a], [b]) => a.localeCompare(b)) : []
}

/** Deterministic SHA-256 fingerprint of an MCP server's executable or connection configuration. */
export function mcpEntryFingerprint(entry: McpServerEntry): string {
  const canonical = isHttpServer(entry)
    ? { type: "http", url: entry.url, headers: sortedEntries(entry.headers) }
    : { type: "stdio", command: entry.command, args: entry.args ?? [], env: sortedEntries(entry.env), cwd: entry.cwd ?? "" }
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex")
}

/** Unified Comet MCP configuration file (`~/.comet/mcp.json`). */
export const mcpConfigPath = () => join(cometHome(), "mcp.json")

/** Optional project-local MCP configuration (`<project>/.comet/mcp.json`), read-only to Comet. */
export const projectMcpConfigPath = (dir: string) => join(dir, ".comet", "mcp.json")

/** Reads `~/.comet/mcp.json`. Returns `{}` when absent or corrupt. */
export function loadMcpConfig(): McpConfigFile {
  const parsed = readJsonObject(mcpConfigPath())
  if (!parsed) return {}
  const mcpServers = sanitizeServerMap(parsed.mcpServers)
  const projects = sanitizeProjects(parsed.projects)
  return {
    ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
    ...(Object.keys(projects).length ? { projects } : {}),
  }
}

/** Resolves all configured external MCP servers visible in `dir` with effective enablement and scope. */
export function loadMcpServers(dir: string): ResolvedMcpServer[] {
  const config = loadMcpConfig()
  const localProject = sanitizeServerMap(readJsonObject(projectMcpConfigPath(dir))?.mcpServers)
  const projectConfig = config.projects?.[dir]
  const overrideProject = projectConfig?.mcpServers ?? {}
  const disabledSet = new Set(projectConfig?.disabled ?? [])
  const approved = projectConfig?.approved ?? {}
  const merged = new Map<
    string,
    { entry: McpServerEntry; scope: "user" | "project"; ownProject: boolean; source: "global" | "project-file" | "project-override" }
  >()

  for (const [name, entry] of Object.entries(config.mcpServers ?? {})) {
    merged.set(name, { entry, scope: "user", ownProject: false, source: "global" })
  }
  for (const [name, entry] of Object.entries(localProject)) {
    merged.set(name, { entry, scope: "project", ownProject: true, source: "project-file" })
  }
  for (const [name, entry] of Object.entries(overrideProject)) {
    merged.set(name, { entry, scope: "project", ownProject: true, source: "project-override" })
  }

  const list: ResolvedMcpServer[] = []
  for (const [name, { entry, scope, ownProject, source }] of merged) {
    if (name === SERVER_NAME) continue
    const enabled =
      source === "project-file"
        ? approved[name] === mcpEntryFingerprint(entry) && !disabledSet.has(name)
        : entry.enabled !== false && !disabledSet.has(name)
    list.push({
      name,
      entry,
      enabled,
      scope,
      ownProject,
      target: targetOf(entry),
    })
  }
  return list.sort((a, b) => Number(b.ownProject) - Number(a.ownProject) || a.name.localeCompare(b.name))
}

/** Toggles an external MCP server on or off for `dir` in `~/.comet/mcp.json`. */
function readRawMcpConfigForWrite(): Record<string, unknown> {
  const path = mcpConfigPath()
  if (!existsSync(path)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    throw new Error(`Cannot update ${path}: file contains invalid JSON (${error instanceof Error ? error.message : String(error)}).`)
  }
  if (!isRecord(parsed)) throw new Error(`Cannot update ${path}: top-level value must be a JSON object.`)
  return { ...parsed }
}

/** Enables or disables a configured MCP server for `dir`, failing closed on corrupt `~/.comet/mcp.json` and preserving unknown fields. */
export function toggleMcpServer(dir: string, name: string, enabled: boolean): void {
  const nextRoot = readRawMcpConfigForWrite()
  const found = loadMcpServers(dir).find((server) => server.name === name)
  if (!found) throw new Error(`Comet has no MCP server named "${name}".`)

  const config = loadMcpConfig()
  const localProject = sanitizeServerMap(readJsonObject(projectMcpConfigPath(dir))?.mcpServers)
  if (nextRoot.projects !== undefined && !isRecord(nextRoot.projects)) {
    throw new Error(`Cannot update ${mcpConfigPath()}: "projects" must be a JSON object.`)
  }
  const rawProjects: Record<string, unknown> = isRecord(nextRoot.projects) ? { ...nextRoot.projects } : {}
  if (rawProjects[dir] !== undefined && !isRecord(rawProjects[dir])) {
    throw new Error(`Cannot update ${mcpConfigPath()}: project entry for "${dir}" must be a JSON object.`)
  }
  const nextProject: Record<string, unknown> = isRecord(rawProjects[dir]) ? { ...rawProjects[dir] } : {}
  const rawProjectServers: Record<string, unknown> = isRecord(nextProject.mcpServers) ? { ...nextProject.mcpServers } : {}
  const nextApproved: Record<string, unknown> = isRecord(nextProject.approved) ? { ...nextProject.approved } : {}
  let disabled = [
    ...new Set((Array.isArray(nextProject.disabled) ? nextProject.disabled : []).filter((entry): entry is string => typeof entry === "string")),
  ]

  if (Object.hasOwn(config.projects?.[dir]?.mcpServers ?? {}, name)) {
    rawProjectServers[name] = { ...(isRecord(rawProjectServers[name]) ? rawProjectServers[name] : {}), enabled }
    nextProject.mcpServers = rawProjectServers
    if (enabled) disabled = disabled.filter((entry) => entry !== name)
  } else if (Object.hasOwn(localProject, name)) {
    // Repo-local `<dir>/.comet/mcp.json` entries stay disabled until this exact config fingerprint is approved.
    if (enabled) nextApproved[name] = mcpEntryFingerprint(localProject[name]!)
    else delete nextApproved[name]
    disabled = disabled.filter((entry) => entry !== name)
  } else {
    const globalEntry = config.mcpServers?.[name]
    if (!globalEntry) throw new Error(`Comet has no MCP server named "${name}".`)
    if (!enabled) {
      if (!disabled.includes(name)) disabled.push(name)
    } else {
      disabled = disabled.filter((entry) => entry !== name)
      if (globalEntry.enabled === false) {
        if (nextRoot.mcpServers !== undefined && !isRecord(nextRoot.mcpServers)) {
          throw new Error(`Cannot update ${mcpConfigPath()}: "mcpServers" must be a JSON object.`)
        }
        const rawServers: Record<string, unknown> = isRecord(nextRoot.mcpServers) ? { ...nextRoot.mcpServers } : {}
        rawServers[name] = { ...(isRecord(rawServers[name]) ? rawServers[name] : {}), enabled: true }
        nextRoot.mcpServers = rawServers
      }
    }
  }

  if (disabled.length) nextProject.disabled = disabled
  else delete nextProject.disabled

  if (Object.keys(nextApproved).length) nextProject.approved = nextApproved
  else delete nextProject.approved

  if (Object.keys(nextProject).length) rawProjects[dir] = nextProject
  else delete rawProjects[dir]

  if (Object.keys(rawProjects).length) nextRoot.projects = rawProjects
  else delete nextRoot.projects

  writeJsonFile(mcpConfigPath(), nextRoot)
}

/**
 * One-time read-only importer from Claude (`~/.claude.json`), Codex (`~/.codex/config.toml`), and
 * Gemini (`~/.gemini/.../mcp_config.json`) when `~/.comet/mcp.json` does not exist yet.
 * Never mutates source files, and skips default homedir paths when `COMET_HOME` is active in tests.
 */
export function importHarnessMcpConfigs(sources?: ImportSources): McpConfigFile {
  if (existsSync(mcpConfigPath())) return loadMcpConfig()

  const resolved: ImportSources =
    sources !== undefined
      ? sources
      : process.env.COMET_HOME
        ? {}
        : {
            claudeJson: join(homedir(), ".claude.json"),
            codexToml: join(homedir(), ".codex", "config.toml"),
            geminiConfigs: [
              join(homedir(), ".gemini", "antigravity", "mcp_config.json"),
              join(homedir(), ".gemini", "config", "mcp_config.json"),
            ],
          }

  const mcpServers: Record<string, McpServerEntry> = {}
  const projects: Record<string, ProjectMcpOverride> = {}
  const addGlobal = (entries: Readonly<Record<string, McpServerEntry>>) => {
    for (const [name, entry] of Object.entries(entries)) {
      if (name === SERVER_NAME || Object.hasOwn(mcpServers, name)) continue
      mcpServers[name] = entry
    }
  }

  if (resolved.claudeJson) {
    const claude = readJsonObject(resolved.claudeJson)
    addGlobal(sanitizeServerMap(claude?.mcpServers, { allowDisabled: true }))
    if (claude?.projects && typeof claude.projects === "object" && !Array.isArray(claude.projects)) {
      for (const [dir, value] of Object.entries(claude.projects as Record<string, unknown>)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) continue
        const servers = sanitizeServerMap((value as Record<string, unknown>).mcpServers, { allowDisabled: true })
        if (Object.keys(servers).length) projects[dir] = { mcpServers: servers }
      }
    }
  }

  if (resolved.codexToml) {
    const codex = readTomlObject(resolved.codexToml)
    addGlobal(sanitizeServerMap(codex?.mcp_servers, { allowHttpHeaders: true }))
  }

  for (const path of resolved.geminiConfigs ?? []) {
    const gemini = readJsonObject(path)
    addGlobal(sanitizeServerMap(gemini?.mcpServers, { allowServerUrl: true, allowDisabled: true }))
  }

  const imported: McpConfigFile = {
    mcpServers,
    ...(Object.keys(projects).length ? { projects } : {}),
  }
  writeJsonFile(mcpConfigPath(), imported)
  return imported
}

function targetOf(entry: McpServerEntry): string {
  return isHttpServer(entry) ? entry.url : [entry.command, ...(entry.args ?? [])].join(" ")
}

function readJsonObject(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function readTomlObject(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = Bun.TOML.parse(readFileSync(path, "utf8"))
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

interface SanitizeOptions {
  readonly allowServerUrl?: boolean
  readonly allowHttpHeaders?: boolean
  readonly allowDisabled?: boolean
}

function sanitizeServerMap(raw: unknown, options: SanitizeOptions = {}): Record<string, McpServerEntry> {
  if (!isRecord(raw)) return {}
  const out: Record<string, McpServerEntry> = {}
  for (const [name, value] of Object.entries(raw)) {
    if (name === SERVER_NAME) continue
    const entry = sanitizeEntry(value, options)
    if (entry) out[name] = entry
  }
  return out
}

function sanitizeEntry(raw: unknown, options: SanitizeOptions): McpServerEntry | undefined {
  if (!isRecord(raw)) return undefined
  const enabled =
    typeof raw.enabled === "boolean"
      ? raw.enabled
      : options.allowDisabled && typeof raw.disabled === "boolean"
        ? !raw.disabled
        : undefined

  const url = typeof raw.url === "string" && raw.url.trim()
    ? raw.url.trim()
    : options.allowServerUrl && typeof raw.serverUrl === "string" && raw.serverUrl.trim()
      ? raw.serverUrl.trim()
      : undefined
  if (url) {
    const headers = sanitizeStringMap(raw.headers) ?? (options.allowHttpHeaders ? sanitizeStringMap(raw.http_headers) : undefined)
    return {
      url,
      ...(headers ? { headers } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    }
  }

  if (typeof raw.command === "string" && raw.command.trim()) {
    const args = Array.isArray(raw.args) && raw.args.every((item) => typeof item === "string") ? raw.args : undefined
    const env = sanitizeStringMap(raw.env)
    const cwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : undefined
    return {
      command: raw.command.trim(),
      ...(args?.length ? { args } : {}),
      ...(env ? { env } : {}),
      ...(cwd ? { cwd } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    }
  }

  return undefined
}

function sanitizeProjects(raw: unknown): Record<string, ProjectMcpOverride> {
  if (!isRecord(raw)) return {}
  const out: Record<string, ProjectMcpOverride> = {}
  for (const [dir, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue
    const mcpServers = sanitizeServerMap(value.mcpServers)
    const disabled = Array.isArray(value.disabled)
      ? [...new Set(value.disabled.filter((item): item is string => typeof item === "string" && item !== SERVER_NAME))]
      : []
    const rawApproved = sanitizeStringMap(value.approved)
    const approved = rawApproved ? Object.fromEntries(Object.entries(rawApproved).filter(([name]) => name !== SERVER_NAME)) : undefined
    const hasApproved = !!approved && Object.keys(approved).length > 0
    if (Object.keys(mcpServers).length || disabled.length || hasApproved) {
      out[dir] = {
        ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
        ...(disabled.length ? { disabled } : {}),
        ...(hasApproved ? { approved } : {}),
      }
    }
  }
  return out
}

function sanitizeStringMap(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") out[key] = value
  }
  return Object.keys(out).length ? out : undefined
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
