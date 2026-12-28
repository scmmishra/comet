import type { McpServerApproval } from "@comet/protocol"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import QuickLRU from "quick-lru"
import { z } from "zod"
import { mainCheckout, samePath, sameProject } from "../../platform/checkouts"
import { cometHome, deepFreeze, fileStamp, readJsonFile, writeJsonFile } from "../../platform/data-files"
import { errorMessage } from "../../platform/errors"
import { isRecord, trimString } from "../../platform/text"
import { SERVER_NAME } from "./server"

export type StdioServerConfig = { readonly command: string; readonly args?: readonly string[]; readonly env?: Readonly<Record<string, string>>; readonly cwd?: string; readonly enabled?: boolean }
export type HttpServerConfig = { readonly url: string; readonly headers?: Readonly<Record<string, string>>; readonly enabled?: boolean }
export type McpServerEntry = StdioServerConfig | HttpServerConfig
export type ProjectMcpOverride = { readonly mcpServers?: Readonly<Record<string, McpServerEntry>>; readonly disabled?: readonly string[]; readonly enabled?: readonly string[]; readonly approved?: Readonly<Record<string, string>> }
export type McpConfigFile = { readonly mcpServers?: Readonly<Record<string, McpServerEntry>>; readonly projects?: Readonly<Record<string, ProjectMcpOverride>> }
export type ResolvedMcpServer = {
  readonly name: string; readonly entry: McpServerEntry; readonly enabled: boolean; readonly scope: "user" | "project"; readonly ownProject: boolean
  readonly target: string; readonly fingerprint: string; readonly needsApproval: boolean; readonly approval?: McpServerApproval
}
export type ImportSources = { readonly claudeJson?: string; readonly codexToml?: string; readonly geminiConfigs?: readonly string[] }
export class McpConfigError extends Error {
  constructor(message: string) { super(message); this.name = "McpConfigError" }
}

export const isHttpServer = (entry: McpServerEntry): entry is HttpServerConfig => "url" in entry && typeof entry.url === "string"
export const targetOf = (entry: McpServerEntry) => (isHttpServer(entry) ? entry.url : [entry.command, ...(entry.args ?? [])].join(" "))
export const mcpConfigPath = () => join(cometHome(), "mcp.json")
const sortedEntries = (r?: Readonly<Record<string, string>>) => (r ? Object.entries(r).sort(([a], [b]) => a.localeCompare(b)) : [])
export function mcpServerApproval(entry: McpServerEntry, fingerprint?: string): McpServerApproval {
  const fp = fingerprint ?? mcpEntryFingerprint(entry)
  return isHttpServer(entry)
    ? { fingerprint: fp, kind: "url", url: entry.url, ...(entry.headers ? { headers: entry.headers } : {}) }
    : { fingerprint: fp, kind: "command", command: entry.command, ...(entry.args?.length ? { args: entry.args } : {}), ...(entry.cwd ? { cwd: entry.cwd } : {}), ...(entry.env ? { env: entry.env } : {}) }
}
export const mcpEntryFingerprint = (entry: McpServerEntry): string => {
  const a = mcpServerApproval(entry, "")
  return Bun.CryptoHasher.hash(
    "sha256",
    JSON.stringify(a.kind === "url" ? { type: "http", url: a.url, headers: sortedEntries(a.headers) } : { type: "stdio", command: a.command, args: a.args ?? [], env: sortedEntries(a.env), cwd: a.cwd ?? "" }),
    "hex",
  )
}

let cachedConfig: { readonly path: string; readonly stamp: string; readonly value: McpConfigFile } | undefined
const cachedProjectServers = new QuickLRU<string, { readonly stamp: string; readonly value: Readonly<Record<string, McpServerEntry>> }>({ maxSize: 32 })
const ArgsSchema = z.array(z.string())
const StringList = z.array(z.unknown()).transform((list) => [...new Set(list.filter((s): s is string => typeof s === "string" && s !== SERVER_NAME))])
const nonEmpty = <T>(v: T | undefined): T | undefined => (v === undefined ? undefined : Array.isArray(v) ? (v.length ? v : undefined) : Object.keys(v as object).length ? v : undefined)
const defined = <T extends Record<string, unknown>>(obj: T): T => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T
const readRecordFile = (path: string) => { const p = readJsonFile(path); return isRecord(p) ? p : undefined }
const setOrDelete = (target: Record<string, unknown>, key: string, value: readonly unknown[] | Record<string, unknown>) => (nonEmpty(value) ? (target[key] = value) : delete target[key])
const missingServer = (name: string) => new McpConfigError(`Comet has no MCP server named "${name}".`)
const stringMap = (raw: unknown) => (isRecord(raw) ? nonEmpty(Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string"))) : undefined)

function loadProjectFileServers(dir: string): Readonly<Record<string, McpServerEntry>> {
  const repo = join(dir, ".mcp.json"), proj = join(dir, ".comet", "mcp.json"), stamp = `${fileStamp(repo)}|${fileStamp(proj)}`
  const cached = cachedProjectServers.get(dir)
  if (cached?.stamp === stamp) return cached.value
  const value = deepFreeze({ ...sanitizeServers(readRecordFile(repo)?.mcpServers, { allowDisabled: true }), ...sanitizeServers(readRecordFile(proj)?.mcpServers) })
  cachedProjectServers.set(dir, { stamp, value })
  return value
}

// A corrupt `~/.comet/mcp.json` must throw and never be overwritten.
function readStrictConfig(): Record<string, unknown> | undefined {
  const path = mcpConfigPath()
  if (!existsSync(path)) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(path, "utf8")) } catch (error) { throw new McpConfigError(`${path} contains invalid JSON (${errorMessage(error)}).`) }
  if (!isRecord(parsed)) throw new McpConfigError(`${path} must hold a JSON object.`)
  return parsed
}

export function loadMcpConfig(): McpConfigFile {
  const path = mcpConfigPath(), stamp = fileStamp(path)
  if (cachedConfig?.path === path && cachedConfig.stamp === stamp) return cachedConfig.value
  const parsed = readStrictConfig()
  if (!parsed) return (cachedConfig = { path, stamp, value: deepFreeze({}) }).value
  if (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers)) throw new McpConfigError(`${path}: "mcpServers" must be a JSON object.`)
  if (parsed.projects !== undefined && !isRecord(parsed.projects)) throw new McpConfigError(`${path}: "projects" must be a JSON object.`)
  const value: McpConfigFile = deepFreeze(defined({ mcpServers: nonEmpty(sanitizeServers(parsed.mcpServers, { strictPath: path })), projects: nonEmpty(sanitizeProjects(parsed.projects, path)) }))
  return (cachedConfig = { path, stamp, value }).value
}

// A project's choices are saved under its main checkout. Git names that by its real path, and the user may have opened it through a link.
const savedUnder = (projects: Readonly<Record<string, unknown>>, dir: string) => { const main = mainCheckout(dir); return Object.hasOwn(projects, main) ? main : (Object.keys(projects).find((k) => samePath(k, main)) ?? main) }

export function loadMcpServers(dir: string): ResolvedMcpServer[] {
  const config = loadMcpConfig(), projects = config.projects ?? {}, key = savedUnder(projects, dir), proj = projects[key]
  // An earlier Comet saved a worktree's choices under its own path. A server the user turned off there must not come back on.
  const disabled = new Set(Object.entries(projects).flatMap(([k, p]) => (p.disabled && (samePath(k, key) || samePath(k, dir)) ? p.disabled : [])))
  const enabledSet = new Set(proj?.enabled), approved = proj?.approved ?? {}
  const merged = new Map<string, ResolvedMcpServer>()
  for (const [map, scope, ownProject, source] of [[config.mcpServers, "user", false, "global"], [loadProjectFileServers(dir), "project", true, "project-file"], [proj?.mcpServers, "project", true, "project-override"]] as const) {
    for (const [name, entry] of Object.entries(map ?? {})) {
      if (name === SERVER_NAME) continue
      // Changing a repo server's command or args revokes approval, so it never spawns the new command.
      const fingerprint = mcpEntryFingerprint(entry), needsApproval = source === "project-file" && approved[name] !== fingerprint
      const enabled = source === "project-file" ? !needsApproval && !disabled.has(name) : source === "global" ? !disabled.has(name) && (entry.enabled !== false || enabledSet.has(name)) : entry.enabled !== false && !disabled.has(name)
      merged.set(name, { name, entry, enabled, scope, ownProject, target: targetOf(entry), fingerprint, needsApproval, ...(needsApproval ? { approval: mcpServerApproval(entry, fingerprint) } : {}) })
    }
  }
  return [...merged.values()].sort((a, b) => Number(b.ownProject) - Number(a.ownProject) || a.name.localeCompare(b.name))
}

const updateConfig = (mutate: (root: Record<string, unknown>) => void) => { const root: Record<string, unknown> = { ...(readStrictConfig() ?? {}) }; mutate(root); writeJsonFile(mcpConfigPath(), root) }
const requireObject = (container: Record<string, unknown>, key: string, label: string): Record<string, unknown> => {
  const value = container[key]
  if (value !== undefined && !isRecord(value)) throw new McpConfigError(`Cannot update ${mcpConfigPath()}: ${label} must be a JSON object.`)
  return value ? { ...value } : {}
}

export function toggleMcpServer(dir: string, name: string, enabled: boolean, fingerprint?: string): void {
  updateConfig((root) => {
    if (!loadMcpServers(dir).some((s) => s.name === name)) throw new Error(`Comet has no MCP server named "${name}".`)
    const config = loadMcpConfig(), local = loadProjectFileServers(dir)
    const rawProjects = requireObject(root, "projects", '"projects"'), key = savedUnder(config.projects ?? {}, dir), nextProject = requireObject(rawProjects, key, `project entry for "${key}"`)
    const nextApproved: Record<string, unknown> = isRecord(nextProject.approved) ? { ...nextProject.approved } : {}
    const hasOverride = Object.hasOwn(config.projects?.[key]?.mcpServers ?? {}, name)
    let disabled = StringList.safeParse(nextProject.disabled).data ?? []
    if (enabled || !hasOverride) disabled = disabled.filter((s) => s !== name)
    const enabledList = (StringList.safeParse(nextProject.enabled).data ?? []).filter((s) => s !== name)
    if (hasOverride) {
      const rawServers: Record<string, unknown> = isRecord(nextProject.mcpServers) ? { ...nextProject.mcpServers } : {}
      rawServers[name] = { ...(isRecord(rawServers[name]) ? rawServers[name] : {}), enabled }
      nextProject.mcpServers = rawServers
    } else if (Object.hasOwn(local, name)) {
      if (enabled) {
        const current = mcpEntryFingerprint(local[name]!)
        if (nextApproved[name] !== current && fingerprint !== current) throw new McpConfigError(`The config for "${name}" changed before you approved it. Review it again.`)
        nextApproved[name] = current
      } else delete nextApproved[name]
    } else {
      const globalEntry = config.mcpServers?.[name]
      if (!globalEntry) throw missingServer(name)
      if (enabled && globalEntry.enabled === false) enabledList.push(name)
      else if (!enabled && globalEntry.enabled !== false) disabled.push(name)
    }
    for (const [k, v] of [["disabled", disabled], ["enabled", enabledList], ["approved", nextApproved]] as const) setOrDelete(nextProject, k, v)
    setOrDelete(rawProjects, key, nextProject)
    // An old entry of a single checkout must not keep off what the project turned on. What it turned off stays in there, since an earlier Comet that shares the file reads only that entry.
    if (enabled) for (const [k, old] of Object.entries(rawProjects)) {
      if (k === key || !isRecord(old) || !Array.isArray(old.disabled) || !old.disabled.includes(name) || !sameProject(k, dir)) continue
      const next = { ...old }
      setOrDelete(next, "disabled", old.disabled.filter((s) => s !== name)); setOrDelete(rawProjects, k, next)
    }
    setOrDelete(root, "projects", rawProjects)
  })
}

const ENTRY_KEYS = ["command", "args", "env", "cwd", "url", "headers"]
const updateUserServers = (mutate: (servers: Record<string, unknown>, root: Record<string, unknown>) => Record<string, unknown> | void) =>
  updateConfig((root) => { const servers = requireObject(root, "mcpServers", '"mcpServers"'); root.mcpServers = mutate(servers, root) ?? servers })

// Each change keeps the fields Comet does not know, in the server and around it.
export function saveUserMcpServer(previous: string | undefined, name: string, entry: McpServerEntry): void {
  updateUserServers((servers, root) => {
    if (!name) throw new McpConfigError("Give the server a name.")
    if (name === SERVER_NAME) throw new McpConfigError(`Comet keeps the name ${SERVER_NAME} for its own tools.`)
    if (previous !== undefined && !Object.hasOwn(servers, previous)) throw missingServer(previous)
    if (name !== previous && Object.hasOwn(servers, name)) throw new McpConfigError(`A server named "${name}" exists already.`)
    const kept = previous !== undefined && isRecord(servers[previous]) ? { ...servers[previous] } : {}
    if (isHttpServer(entry) !== ("url" in kept)) delete kept.type
    for (const key of ENTRY_KEYS) delete kept[key]
    const next = { ...kept, ...entry }
    if (previous !== undefined && previous !== name) renameInProjects(root, previous, name)
    return previous === undefined ? { ...servers, [name]: next } : Object.fromEntries(Object.entries(servers).map(([k, v]) => [k === previous ? name : k, k === previous ? next : v]))
  })
}

export const removeUserMcpServer = (name: string) =>
  updateUserServers((servers, root) => { if (!Object.hasOwn(servers, name)) throw missingServer(name); delete servers[name]; renameInProjects(root, name, undefined) })

export const enableUserMcpServer = (name: string, enabled: boolean) =>
  updateUserServers((servers) => {
    const server = servers[name]
    if (!isRecord(server)) throw missingServer(name)
    const { enabled: _, ...rest } = server
    servers[name] = enabled ? rest : { ...rest, enabled: false }
  })

// A project turns a user server on or off by its name, so the name moves with it or goes with it.
function renameInProjects(root: Record<string, unknown>, from: string, to: string | undefined) {
  if (!isRecord(root.projects)) return
  root.projects = Object.fromEntries(
    Object.entries(root.projects).map(([dir, project]) => {
      if (!isRecord(project)) return [dir, project]
      const next = { ...project }
      for (const list of ["disabled", "enabled"] as const) if (Array.isArray(next[list]) && next[list].includes(from)) setOrDelete(next, list, [...new Set(next[list].flatMap((e) => (e === from ? (to === undefined ? [] : [to]) : [e])))])
      return [dir, next]
    }),
  )
}

export function importHarnessMcpConfigs(sources?: ImportSources): McpConfigFile {
  if (existsSync(mcpConfigPath())) return loadMcpConfig()
  const resolved: ImportSources = sources ?? (process.env.COMET_HOME ? {} : { claudeJson: join(homedir(), ".claude.json"), codexToml: join(homedir(), ".codex", "config.toml"), geminiConfigs: [join(homedir(), ".gemini", "antigravity", "mcp_config.json"), join(homedir(), ".gemini", "config", "mcp_config.json")] })
  const mcpServers: Record<string, McpServerEntry> = {}, projects: Record<string, ProjectMcpOverride> = {}
  const addGlobal = (entries: Readonly<Record<string, McpServerEntry>>) => { for (const [name, entry] of Object.entries(entries)) if (name !== SERVER_NAME && !Object.hasOwn(mcpServers, name)) mcpServers[name] = entry }
  const claude = resolved.claudeJson ? readRecordFile(resolved.claudeJson) : undefined
  addGlobal(sanitizeServers(claude?.mcpServers, { allowDisabled: true }))
  if (isRecord(claude?.projects)) for (const [dir, val] of Object.entries(claude.projects)) {
    const servers = isRecord(val) ? nonEmpty(sanitizeServers(val.mcpServers, { allowDisabled: true })) : undefined
    if (!servers) continue
    const key = savedUnder(projects, dir), others = projects[key]?.mcpServers
    projects[key] = { mcpServers: samePath(key, dir) ? { ...others, ...servers } : { ...servers, ...others } }
  }
  if (resolved.codexToml) try { const codex: unknown = Bun.TOML.parse(readFileSync(resolved.codexToml, "utf8")); if (isRecord(codex)) addGlobal(sanitizeServers(codex.mcp_servers, { allowHttpHeaders: true })) } catch {}
  for (const path of resolved.geminiConfigs ?? []) addGlobal(sanitizeServers(readRecordFile(path)?.mcpServers, { allowServerUrl: true, allowDisabled: true }))
  const imported: McpConfigFile = defined({ mcpServers, projects: nonEmpty(projects) })
  writeJsonFile(mcpConfigPath(), imported)
  return imported
}

type SanitizeOptions = { readonly allowServerUrl?: boolean; readonly allowHttpHeaders?: boolean; readonly allowDisabled?: boolean; readonly strictPath?: string }

function sanitizeServers(raw: unknown, opts: SanitizeOptions = {}): Record<string, McpServerEntry> {
  if (!isRecord(raw)) return {}
  const out: Record<string, McpServerEntry> = {}
  for (const [name, value] of Object.entries(raw)) {
    if (name === SERVER_NAME || !isRecord(value)) continue
    const enabled = typeof value.enabled === "boolean" ? value.enabled : opts.allowDisabled && typeof value.disabled === "boolean" ? !value.disabled : undefined
    const url = trimString(value.url) ?? (opts.allowServerUrl ? trimString(value.serverUrl) : undefined)
    if (url) { out[name] = defined({ url, headers: stringMap(value.headers) ?? (opts.allowHttpHeaders ? stringMap(value.http_headers) : undefined), enabled }); continue }
    const command = trimString(value.command)
    if (!command) continue
    const parsedArgs = value.args === undefined ? undefined : ArgsSchema.safeParse(value.args)
    if (parsedArgs && !parsedArgs.success) { if (opts.strictPath) throw new McpConfigError(`${opts.strictPath}: server "${name}" has invalid "args" (expected an array of strings).`); continue }
    out[name] = defined({ command, args: nonEmpty(parsedArgs?.data), env: stringMap(value.env), cwd: trimString(value.cwd), enabled })
  }
  return out
}

function sanitizeProjects(raw: unknown, strictPath?: string): Record<string, ProjectMcpOverride> {
  if (!isRecord(raw)) return {}
  const out: Record<string, ProjectMcpOverride> = {}
  for (const [dir, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue
    const rawApproved = stringMap(value.approved)
    const entry = defined({ mcpServers: nonEmpty(sanitizeServers(value.mcpServers, { strictPath })), disabled: nonEmpty(StringList.safeParse(value.disabled).data), enabled: nonEmpty(StringList.safeParse(value.enabled).data), approved: nonEmpty(rawApproved ? Object.fromEntries(Object.entries(rawApproved).filter(([name]) => name !== SERVER_NAME)) : undefined) })
    if (nonEmpty(entry)) out[dir] = entry
  }
  return out
}
