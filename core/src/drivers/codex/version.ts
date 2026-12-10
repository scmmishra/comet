import type { AgentVersion } from "@comet/protocol"
import { isNewer } from "../../platform/versions"

const LATEST = "https://registry.npmjs.org/@openai/codex/latest"
const LOOKUP_TIMEOUT_MS = 4000
const VERSION = /^\d+\.\d+\.\d+$/

interface LookupOptions {
  readonly fetcher?: (url: string, init: RequestInit) => Promise<Response>
}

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
