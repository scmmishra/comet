import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import type { AgentVersion } from "@comet/protocol"
import { existsSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { readJsonFile } from "../../platform/data-files"
import { execOutput, which } from "../../platform/environment"
import { isNewer } from "../../platform/versions"

type ClaudeSdk = typeof import("@anthropic-ai/claude-agent-sdk")
interface ProbeOptions { readonly thread?: string; readonly loadMcp?: boolean; readonly skipConnectors?: boolean }

export const NO_CLAUDE_CODE = "Comet runs the Claude Code installed on this Mac, and found no `claude` on your PATH. Install Claude Code, then send again."
const CHANNELS = ["latest", "stable"] as const, MANAGED_MCP = "/Library/Application Support/ClaudeCode/managed-mcp.json"
let foundPath: string | undefined, loadedSdk: Promise<ClaudeSdk> | undefined

export const configDir = () => process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude")
export const claudeSdk = (): Promise<ClaudeSdk> => (loadedSdk ??= import("@anthropic-ai/claude-agent-sdk"))
export const claudeCodeFile = async () => { try { return realpathSync(await claudeCodePath()) } catch { return undefined } }
const isNativeInstall = (path: string) => { try { return realpathSync(path).includes("/.local/share/claude/versions/") } catch { return false } }
export async function claudeCodePath(): Promise<string> {
  foundPath ??= process.env.COMET_CLAUDE || which("claude") || undefined
  if (!foundPath) throw new Error(NO_CLAUDE_CODE)
  return foundPath
}
export const updateChannel = (settingsFile = join(configDir(), "settings.json")): (typeof CHANNELS)[number] =>
  CHANNELS.find((known) => known === readJsonFile<{ autoUpdatesChannel?: unknown }>(settingsFile)?.autoUpdatesChannel) ?? "latest"
export const installedVersion = async (path: string, timeoutMs = 20_000) => {
  try {
    return /\d+\.\d+\.\d+/.exec((await execOutput([path, "--version"], { timeout: timeoutMs })).stdout)?.[0]
  } catch {
    return undefined
  }
}
export async function claudeCodeVersion(resolvePath = claudeCodePath): Promise<AgentVersion> {
  const path = await resolvePath().catch(() => undefined)
  if (!path) return { updateAvailable: false, updatable: false }
  const latestPromise = fetch(`https://downloads.claude.ai/claude-code-releases/${updateChannel()}`, { signal: AbortSignal.timeout(4000) })
    .then(async (res) => { const t = res.ok ? (await res.text()).trim() : ""; return /^\d+\.\d+\.\d+$/.test(t) ? t : undefined }).catch(() => undefined)
  const [installed, latest] = await Promise.all([installedVersion(path), latestPromise])
  return { ...(installed ? { installed } : {}), ...(latest ? { latest } : {}), updateAvailable: !!installed && !!latest && isNewer(latest, installed), updatable: isNativeInstall(path) }
}
export async function updateClaudeCode() {
  const path = await claudeCodePath()
  if (!isNativeInstall(path)) throw new Error("Comet updates only Claude Code's native install. Update this one the way you installed it.")
  const { code, stderr } = await execOutput([path, "update"])
  if (code !== 0) throw new Error(`Claude Code could not update: ${stderr.trim() || `exit code ${code}`}`)
}

export const mcpOptions = (options: ProbeOptions, managedMcp = MANAGED_MCP): Pick<Options, "mcpServers" | "strictMcpConfig"> =>
  options.loadMcp ? {} : existsSync(managedMcp) ? { mcpServers: {} } : { mcpServers: {}, strictMcpConfig: true }
export const connectorOptions = (options: ProbeOptions): Pick<Options, "env"> =>
  options.skipConnectors ? { env: { ...process.env, ENABLE_CLAUDEAI_MCP_SERVERS: "false" } } : {}

// The prompt never yields, so nothing reaches the model.
export async function probe<T>(dir: string, read: (running: Query) => Promise<T>, options: ProbeOptions = {}): Promise<T | undefined> {
  const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 20_000)
  let running: Query | undefined
  try {
    const [{ query }, executable] = await Promise.all([claudeSdk(), claudeCodePath()])
    running = query({
      prompt: (async function* (): AsyncGenerator<SDKUserMessage> { await new Promise((r) => abort.signal.addEventListener("abort", r)) })(),
      // A probe must leave nothing behind: no persisted session, hooks or MCP servers.
      options: { pathToClaudeCodeExecutable: executable, cwd: dir, abortController: abort, persistSession: false, settings: { disableAllHooks: true }, ...mcpOptions(options), ...connectorOptions(options), ...(options.thread ? { resume: options.thread } : {}) },
    })
    await running.initializationResult()
    return await read(running)
  } catch { return undefined } finally { clearTimeout(timer); abort.abort(); try { running?.close() } catch {} }
}
