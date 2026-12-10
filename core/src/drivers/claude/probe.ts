import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import { existsSync } from "node:fs"
import { claudeCodePath } from "./executable"
import { claudeSdk } from "./sdk"

const PROBE_TIMEOUT_MS = 20_000
const MANAGED_MCP = "/Library/Application Support/ClaudeCode/managed-mcp.json"

interface ProbeOptions {
  readonly thread?: string
  readonly loadMcp?: boolean
  readonly skipConnectors?: boolean
}

// The prompt never yields, so nothing reaches the model.
export async function probe<T>(dir: string, read: (running: Query) => Promise<T>, options: ProbeOptions = {}): Promise<T | undefined> {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), PROBE_TIMEOUT_MS)
  let running: Query | undefined
  try {
    const [{ query }, executable] = await Promise.all([claudeSdk(), claudeCodePath()])
    running = query({
      prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
        await new Promise((resolve) => abort.signal.addEventListener("abort", resolve))
      })(),
      // A probe must leave nothing behind: no persisted session, hooks or MCP servers.
      options: {
        pathToClaudeCodeExecutable: executable,
        cwd: dir,
        abortController: abort,
        persistSession: false,
        settings: { disableAllHooks: true },
        ...mcpOptions(options),
        ...connectorOptions(options),
        ...(options.thread ? { resume: options.thread } : {}),
      },
    })
    await running.initializationResult()
    return await read(running)
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    abort.abort()
    try {
      running?.close()
    } catch {
    }
  }
}

export function mcpOptions(options: ProbeOptions, managedMcp = MANAGED_MCP): Pick<Options, "mcpServers" | "strictMcpConfig"> {
  if (options.loadMcp) return {}
  return existsSync(managedMcp) ? { mcpServers: {} } : { mcpServers: {}, strictMcpConfig: true }
}

export function connectorOptions(options: ProbeOptions): Pick<Options, "env"> {
  return options.skipConnectors ? { env: { ...process.env, ENABLE_CLAUDEAI_MCP_SERVERS: "false" } } : {}
}
