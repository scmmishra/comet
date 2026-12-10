import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import { existsSync } from "node:fs"
import { claudeCodePath } from "./executable"
import { claudeSdk } from "./sdk"

const PROBE_TIMEOUT_MS = 20_000
/** An administrator's MCP servers. Claude Code refuses --strict-mcp-config while this file exists, as T3 Code found. */
const MANAGED_MCP = "/Library/Application Support/ClaudeCode/managed-mcp.json"

interface ProbeOptions {
  /** A thread to load first, to read about it. */
  readonly thread?: string
  /** Starts the project's MCP servers, as a session would, to read or change them. Probes skip them otherwise. */
  readonly loadMcp?: boolean
  /** Leaves out claude.ai's connectors, which load even with strict MCP config, for a probe that has no use for them. */
  readonly skipConnectors?: boolean
}

/**
 * Asks Claude Code about the account the way T3 Code does: a query whose prompt never yields, so
 * nothing reaches the model. `read` runs once the query has started. A failure or a timeout gives
 * undefined, because what a probe reads is extra information.
 */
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
      // A probe must leave nothing behind: no saved session, no hooks run, and no MCP servers started unless asked.
      // `resume` loads a thread to read about it. Without persistSession, nothing is written to it.
      options: {
        // The probe asks the same Claude Code the sessions run.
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
      // Query may not have started cleanly or may already be closed.
    }
  }
}

/** Keeps MCP servers out of a probe unless it asks for them. An administrator's servers start all the same. */
export function mcpOptions(options: ProbeOptions, managedMcp = MANAGED_MCP): Pick<Options, "mcpServers" | "strictMcpConfig"> {
  if (options.loadMcp) return {}
  return existsSync(managedMcp) ? { mcpServers: {} } : { mcpServers: {}, strictMcpConfig: true }
}

/** Claude Code reads this variable at start, so it goes in the process's environment. After T3 Code. */
export function connectorOptions(options: ProbeOptions): Pick<Options, "env"> {
  return options.skipConnectors ? { env: { ...process.env, ENABLE_CLAUDEAI_MCP_SERVERS: "false" } } : {}
}
