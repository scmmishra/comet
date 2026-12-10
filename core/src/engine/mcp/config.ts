import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { cometHome, deepFreeze, fileStamp, writeJsonFile } from "../../platform/data-files"
import { SERVER_NAME } from "./server"

export interface StdioServerConfig {
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly enabled?: boolean
}

export interface HttpServerConfig {
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly enabled?: boolean
}

export type McpServerEntry = StdioServerConfig | HttpServerConfig

export interface ProjectMcpOverride {
  readonly mcpServers?: Readonly<Record<string, McpServerEntry>>
  readonly disabled?: readonly string[]
  readonly enabled?: readonly string[]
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

export class McpConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "McpConfigError"
  }
}

export const isHttpServer = (entry: McpServerEntry): entry is HttpServerConfig => "url" in entry && typeof entry.url === "string"

function sortedEntries(record?: Readonly<Record<string, string>>): [string, string][] {
  return record ? Object.entries(record).sort(([a], [b]) => a.localeCompare(b)) : []
}

export function mcpEntryFingerprint(entry: McpServerEntry): string {
  const canonical = isHttpServer(entry)
    ? { type: "http", url: entry.url, headers: sortedEntries(entry.headers) }
    : { type: "stdio", command: entry.command, args: entry.args ?? [], env: sortedEntries(entry.env), cwd: entry.cwd ?? "" }
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex")
}

export const mcpConfigPath = () => join(cometHome(), "mcp.json")

export const projectMcpConfigPath = (dir: string) => join(dir, ".comet", "mcp.json")

export const repoMcpConfigPath = (dir: string) => join(dir, ".mcp.json")

let cachedMcpConfig: { readonly path: string; readonly stamp: string; readonly value: McpConfigFile } | undefined
const cachedProjectServers = new Map<string, { readonly stamp: string; readonly value: Readonly<Record<string, McpServerEntry>> }>()

function loadProjectFileServers(dir: string): Readonly<Record<string, McpServerEntry>> {
  const repoPath = repoMcpConfigPath(dir)
  const projPath = projectMcpConfigPath(dir)
  const stamp = `${fileStamp(repoPath)}|${fileStamp(projPath)}`
  const cached = cachedProjectServers.get(dir)
  if (cached && cached.stamp === stamp) return cached.value
  const value = deepFreeze({
    ...sanitizeServerMap(readJsonObject(repoPath)?.mcpServers, { allowDisabled: true }),
    ...sanitizeServerMap(readJsonObject(projPath)?.mcpServers),
  })
  if (cachedProjectServers.size >= 32) {
    const oldest = cachedProjectServers.keys().next().value
    if (oldest !== undefined) cachedProjectServers.delete(oldest)
  }
  cachedProjectServers.set(dir, { stamp, value })
  return value
}

// A corrupt `~/.comet/mcp.json` must throw and never be overwritten.
function readStrictMcpConfigFile(): Record<string, unknown> | undefined {
  const path = mcpConfigPath()
  if (!existsSync(path)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    throw new McpConfigError(`${path} contains invalid JSON (${error instanceof Error ? error.message : String(error)}).`)
  }
  if (!isRecord(parsed)) throw new McpConfigError(`${path} must hold a JSON object.`)
  return parsed
}

export function loadMcpConfig(): McpConfigFile {
  const path = mcpConfigPath()
  const stamp = fileStamp(path)
  if (cachedMcpConfig && cachedMcpConfig.path === path && cachedMcpConfig.stamp === stamp) {
    return cachedMcpConfig.value
  }
  const parsed = readStrictMcpConfigFile()
  if (!parsed) {
    cachedMcpConfig = { path, stamp, value: deepFreeze({}) }
    return cachedMcpConfig.value
  }
  if (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers)) throw new McpConfigError(`${path}: "mcpServers" must be a JSON object.`)
  if (parsed.projects !== undefined && !isRecord(parsed.projects)) throw new McpConfigError(`${path}: "projects" must be a JSON object.`)
  const mcpServers = sanitizeServerMap(parsed.mcpServers, { strictPath: path })
  const projects = sanitizeProjects(parsed.projects, path)
  const value: McpConfigFile = deepFreeze({
    ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
    ...(Object.keys(projects).length ? { projects } : {}),
  })
  cachedMcpConfig = { path, stamp, value }
  return value
}

export function loadMcpServers(dir: string): ResolvedMcpServer[] {
  const config = loadMcpConfig()
  const localProject = loadProjectFileServers(dir)
  const projectConfig = config.projects?.[dir]
  const overrideProject = projectConfig?.mcpServers ?? {}
  const disabledSet = new Set(projectConfig?.disabled ?? [])
  const enabledSet = new Set(projectConfig?.enabled ?? [])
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
        // Changing a repo server's command or args revokes approval, so it never spawns the new command.
        ? approved[name] === mcpEntryFingerprint(entry) && !disabledSet.has(name)
        : source === "global"
          ? !disabledSet.has(name) && (entry.enabled !== false || enabledSet.has(name))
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

function readRawMcpConfigForWrite(): Record<string, unknown> {
  const parsed = readStrictMcpConfigFile()
  return parsed ? { ...parsed } : {}
}

export function toggleMcpServer(dir: string, name: string, enabled: boolean): void {
  const nextRoot = readRawMcpConfigForWrite()
  const found = loadMcpServers(dir).find((server) => server.name === name)
  if (!found) throw new Error(`Comet has no MCP server named "${name}".`)

  const config = loadMcpConfig()
  const localProject = loadProjectFileServers(dir)
  if (nextRoot.projects !== undefined && !isRecord(nextRoot.projects)) {
    throw new McpConfigError(`Cannot update ${mcpConfigPath()}: "projects" must be a JSON object.`)
  }
  const rawProjects: Record<string, unknown> = isRecord(nextRoot.projects) ? { ...nextRoot.projects } : {}
  if (rawProjects[dir] !== undefined && !isRecord(rawProjects[dir])) {
    throw new McpConfigError(`Cannot update ${mcpConfigPath()}: project entry for "${dir}" must be a JSON object.`)
  }
  const nextProject: Record<string, unknown> = isRecord(rawProjects[dir]) ? { ...rawProjects[dir] } : {}
  const rawProjectServers: Record<string, unknown> = isRecord(nextProject.mcpServers) ? { ...nextProject.mcpServers } : {}
  const nextApproved: Record<string, unknown> = isRecord(nextProject.approved) ? { ...nextProject.approved } : {}
  let disabled = [
    ...new Set((Array.isArray(nextProject.disabled) ? nextProject.disabled : []).filter((entry): entry is string => typeof entry === "string")),
  ]
  let enabledList = [
    ...new Set((Array.isArray(nextProject.enabled) ? nextProject.enabled : []).filter((entry): entry is string => typeof entry === "string")),
  ]

  if (Object.hasOwn(config.projects?.[dir]?.mcpServers ?? {}, name)) {
    rawProjectServers[name] = { ...(isRecord(rawProjectServers[name]) ? rawProjectServers[name] : {}), enabled }
    nextProject.mcpServers = rawProjectServers
    if (enabled) disabled = disabled.filter((entry) => entry !== name)
    enabledList = enabledList.filter((entry) => entry !== name)
  } else if (Object.hasOwn(localProject, name)) {
    if (enabled) nextApproved[name] = mcpEntryFingerprint(localProject[name]!)
    else delete nextApproved[name]
    disabled = disabled.filter((entry) => entry !== name)
    enabledList = enabledList.filter((entry) => entry !== name)
  } else {
    const globalEntry = config.mcpServers?.[name]
    if (!globalEntry) throw new Error(`Comet has no MCP server named "${name}".`)
    if (!enabled) {
      enabledList = enabledList.filter((entry) => entry !== name)
      if (globalEntry.enabled !== false && !disabled.includes(name)) disabled.push(name)
    } else {
      disabled = disabled.filter((entry) => entry !== name)
      if (globalEntry.enabled === false && !enabledList.includes(name)) enabledList.push(name)
    }
  }

  if (disabled.length) nextProject.disabled = disabled
  else delete nextProject.disabled

  if (enabledList.length) nextProject.enabled = enabledList
  else delete nextProject.enabled

  if (Object.keys(nextApproved).length) nextProject.approved = nextApproved
  else delete nextProject.approved

  if (Object.keys(nextProject).length) rawProjects[dir] = nextProject
  else delete rawProjects[dir]

  if (Object.keys(rawProjects).length) nextRoot.projects = rawProjects
  else delete nextRoot.projects

  writeJsonFile(mcpConfigPath(), nextRoot)
}

const STDIO_KEYS = ["command", "args", "env", "cwd"]
const HTTP_KEYS = ["url", "headers"]

// Each change keeps the fields Comet does not know, in the server and around it.
export function saveUserMcpServer(previous: string | undefined, name: string, entry: McpServerEntry): void {
  const root = readRawMcpConfigForWrite()
  const servers = rawUserServers(root)
  if (!name) throw new McpConfigError("Give the server a name.")
  if (name === SERVER_NAME) throw new McpConfigError(`Comet keeps the name ${SERVER_NAME} for its own tools.`)
  if (previous !== undefined && !Object.hasOwn(servers, previous)) throw new McpConfigError(`Comet has no MCP server named "${previous}".`)
  if (name !== previous && Object.hasOwn(servers, name)) throw new McpConfigError(`A server named "${name}" exists already.`)
  const kept = previous !== undefined && isRecord(servers[previous]) ? { ...servers[previous] } : {}
  const http = isHttpServer(entry)
  if (http !== ("url" in kept)) delete kept.type
  for (const key of [...STDIO_KEYS, ...HTTP_KEYS]) delete kept[key]
  const next = { ...kept, ...entry }
  const renamed: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(servers)) {
    if (key === previous) renamed[name] = next
    else renamed[key] = value
  }
  if (previous === undefined) renamed[name] = next
  root.mcpServers = renamed
  if (previous !== undefined && previous !== name) renameInProjects(root, previous, name)
  writeJsonFile(mcpConfigPath(), root)
}

export function removeUserMcpServer(name: string): void {
  const root = readRawMcpConfigForWrite()
  const servers = rawUserServers(root)
  if (!Object.hasOwn(servers, name)) throw new McpConfigError(`Comet has no MCP server named "${name}".`)
  delete servers[name]
  root.mcpServers = servers
  renameInProjects(root, name, undefined)
  writeJsonFile(mcpConfigPath(), root)
}

export function enableUserMcpServer(name: string, enabled: boolean): void {
  const root = readRawMcpConfigForWrite()
  const servers = rawUserServers(root)
  const server = servers[name]
  if (!isRecord(server)) throw new McpConfigError(`Comet has no MCP server named "${name}".`)
  const next = { ...server }
  if (enabled) delete next.enabled
  else next.enabled = false
  servers[name] = next
  root.mcpServers = servers
  writeJsonFile(mcpConfigPath(), root)
}

function rawUserServers(root: Record<string, unknown>): Record<string, unknown> {
  if (root.mcpServers !== undefined && !isRecord(root.mcpServers)) throw new McpConfigError(`Cannot update ${mcpConfigPath()}: "mcpServers" must be a JSON object.`)
  return { ...(root.mcpServers ?? {}) }
}

// A project turns a user server on or off by its name, so the name moves with it or goes with it.
function renameInProjects(root: Record<string, unknown>, from: string, to: string | undefined) {
  if (!isRecord(root.projects)) return
  const projects: Record<string, unknown> = {}
  for (const [dir, project] of Object.entries(root.projects)) {
    if (!isRecord(project)) {
      projects[dir] = project
      continue
    }
    const next = { ...project }
    for (const list of ["disabled", "enabled"] as const) {
      const names = next[list]
      if (!Array.isArray(names) || !names.includes(from)) continue
      const kept = names.flatMap((entry) => (entry === from ? (to === undefined ? [] : [to]) : [entry]))
      if (kept.length) next[list] = [...new Set(kept)]
      else delete next[list]
    }
    projects[dir] = next
  }
  root.projects = projects
}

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

export function targetOf(entry: McpServerEntry): string {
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
  readonly strictPath?: string
  readonly serverName?: string
}

function sanitizeServerMap(raw: unknown, options: SanitizeOptions = {}): Record<string, McpServerEntry> {
  if (!isRecord(raw)) return {}
  const out: Record<string, McpServerEntry> = {}
  for (const [name, value] of Object.entries(raw)) {
    if (name === SERVER_NAME) continue
    const entry = sanitizeEntry(value, options.strictPath ? { ...options, serverName: name } : options)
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
    const args = raw.args === undefined ? undefined : Array.isArray(raw.args) && raw.args.every((item) => typeof item === "string") ? raw.args : null
    if (args === null) {
      if (options.strictPath) {
        throw new McpConfigError(`${options.strictPath}: server "${options.serverName ?? ""}" has invalid "args" (expected an array of strings).`)
      }
      return undefined
    }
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

function sanitizeProjects(raw: unknown, strictPath?: string): Record<string, ProjectMcpOverride> {
  if (!isRecord(raw)) return {}
  const out: Record<string, ProjectMcpOverride> = {}
  for (const [dir, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue
    const mcpServers = sanitizeServerMap(value.mcpServers, { strictPath })
    const disabled = Array.isArray(value.disabled)
      ? [...new Set(value.disabled.filter((item): item is string => typeof item === "string" && item !== SERVER_NAME))]
      : []
    const enabled = Array.isArray(value.enabled)
      ? [...new Set(value.enabled.filter((item): item is string => typeof item === "string" && item !== SERVER_NAME))]
      : []
    const rawApproved = sanitizeStringMap(value.approved)
    const approved = rawApproved ? Object.fromEntries(Object.entries(rawApproved).filter(([name]) => name !== SERVER_NAME)) : undefined
    const hasApproved = !!approved && Object.keys(approved).length > 0
    if (Object.keys(mcpServers).length || disabled.length || enabled.length || hasApproved) {
      out[dir] = {
        ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
        ...(disabled.length ? { disabled } : {}),
        ...(enabled.length ? { enabled } : {}),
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
