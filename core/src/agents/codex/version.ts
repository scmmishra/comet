import type { AgentVersion } from "@comet/protocol"
import { isNewer } from "../../platform/versions"

/** Where npm names the newest Codex CLI, the package T3 Code checks. */
const LATEST = "https://registry.npmjs.org/@openai/codex/latest"
const LOOKUP_TIMEOUT_MS = 4000
/** A release. npm's latest is never a prerelease, and Comet compares only releases. */
const VERSION = /^\d+\.\d+\.\d+$/

interface LookupOptions {
  /** A test's, in place of the network. */
  readonly fetcher?: (url: string, init: RequestInit) => Promise<Response>
}

/**
 * The Codex that runs against the newest on npm. Comet runs the user's own Codex and does not update it, so
 * it only says a newer one is out. Without an answer from npm, such as offline, it says only what is installed.
 */
export async function checkForUpdate(installed: string, { fetcher = fetch }: LookupOptions = {}): Promise<AgentVersion> {
  const latest = await latestVersion(fetcher)
  return { installed, ...(latest ? { latest } : {}), updateAvailable: !!latest && isNewer(latest, installed), updatable: false }
}

async function latestVersion(fetcher: NonNullable<LookupOptions["fetcher"]>) {
  try {
    const response = await fetcher(LATEST, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) })
    const { version } = response.ok ? ((await response.json()) as { version?: unknown }) : {}
    return typeof version === "string" && VERSION.test(version) ? version : undefined
  } catch {
    return undefined
  }
}
