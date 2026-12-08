import { readFileSync } from "node:fs"
import { join } from "node:path"
import { geminiHome } from "./home"

/**
 * How long the first prompt of an agy process waits at most for the user's MCP servers. T3 Code waits 10
 * seconds. The wait reads an API agy keeps for itself, so Comet keeps it shorter.
 */
export const MCP_WAIT_LIMIT_MS = 5_000
/** How often the wait asks agy again, as T3 Code asks. */
const POLL_MS = 250
/** The line of agy's log that names its language server's port, as T3 Code reads it. */
const PORT_LINE = /^I.* server\.go:\d+\] Language server listening on random port at (\d+) for HTTP\r?$/m
const HIGHEST_PORT = 65_535
/** What agy reports for a server it has done with: loaded, failed, or turned off by an admin. */
const SETTLED = new Set(["MCP_SERVER_STATUS_READY", "MCP_SERVER_STATUS_ERROR", "MCP_SERVER_STATUS_DISABLED_BY_ADMIN"])
/** What agy reports for a server it still loads. */
const PENDING = "MCP_SERVER_STATUS_PENDING"

/** The MCP servers agy loads from the user's `mcp_config.json`, by name: those not turned off. */
export function userMcpServers(home = geminiHome()): string[] {
  try {
    const config = JSON.parse(readFileSync(join(home, "config", "mcp_config.json"), "utf8")) as { mcpServers?: unknown }
    const servers = config.mcpServers
    if (!servers || typeof servers !== "object") return []
    return Object.entries(servers as Record<string, unknown>).flatMap(([name, server]) => (server && typeof server === "object" && (server as { disabled?: unknown }).disabled === true ? [] : [name]))
  } catch {
    return []
  }
}

/**
 * Waits until agy has loaded each of `servers`, as T3 Code does. agy loads the user's MCP servers only after
 * it answered `session/new`, so a prompt sent at once may miss their tools. agy says which it has loaded only
 * through its language server's own API, on a port its log names. That API is agy's, not ACP's, so any answer
 * Comet does not know ends the wait, as does a log with no port, a failed call, the process's end or
 * `limitMs`. It never throws.
 */
export async function waitForMcpServers(log: string, servers: readonly string[], ended: Promise<unknown>, limitMs = MCP_WAIT_LIMIT_MS) {
  const port = portIn(log)
  if (!port || !servers.length) return
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), limitMs)
  const abort = () => stop.abort()
  ended.then(abort, abort)
  try {
    while (!stop.signal.aborted && (await stillLoading(port, servers, stop.signal))) await pause(POLL_MS, stop.signal)
  } finally {
    clearTimeout(timer)
  }
}

/** The port agy's log names, or undefined for a log Comet cannot read or one without it. */
function portIn(log: string): number | undefined {
  try {
    const port = Number(PORT_LINE.exec(readFileSync(log, "utf8"))?.[1])
    return Number.isInteger(port) && port > 0 && port <= HIGHEST_PORT ? port : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether agy still loads one of `servers`. A server it has not listed yet still loads, as T3 Code reads it.
 * An answer Comet does not know, or a failed call, says no.
 */
async function stillLoading(port: number, servers: readonly string[], signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/GetMcpServerStates`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1" },
      body: "{}",
      redirect: "error",
      signal,
    })
    if (!response.ok) return false
    const { states } = (await response.json()) as { states?: unknown }
    if (!Array.isArray(states)) return false
    const status = new Map((states as { spec?: { serverName?: unknown }; status?: unknown }[]).map((state) => [state?.spec?.serverName, state?.status]))
    const reported = servers.map((name) => status.get(name))
    if (reported.some((one) => one !== undefined && one !== PENDING && !SETTLED.has(one as string))) return false
    return reported.some((one) => one === undefined || one === PENDING)
  } catch {
    return false
  }
}

/** Waits `ms`, or less once `signal` aborts. */
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true })
  })
}
