import { realpathSync, statSync } from "node:fs"
import type { AgentVersion } from "@comet/protocol"
import { which } from "../../platform/environment"
import { isNewer } from "../../platform/versions"

const LATEST = "https://registry.npmjs.org/@openai/codex/latest", VERSION = /^\d+\.\d+\.\d+$/
let found: string | undefined

export const codexPath = (): string | undefined => (found ??= process.env.COMET_CODEX || which("codex") || undefined)
export function codexBinary(): string | undefined {
  const path = codexPath()
  if (!path) return undefined
  try { const file = realpathSync(path); return `${file}@${statSync(file).mtimeMs}` } catch { return undefined }
}
export class CodexMissing extends Error { constructor() { super("Install the Codex CLI so `codex` is on your PATH.") } }

export async function checkForUpdate(installed: string, { fetcher = fetch }: { readonly fetcher?: (url: string, init: RequestInit) => Promise<Response> } = {}): Promise<AgentVersion> {
  let latest: string | undefined
  try {
    const res = await fetcher(LATEST, { signal: AbortSignal.timeout(4000) })
    const version = res.ok ? ((await res.json()) as { version?: unknown }).version : undefined
    if (typeof version === "string" && VERSION.test(version)) latest = version
  } catch {}
  return { installed, ...(latest ? { latest } : {}), updateAvailable: !!latest && isNewer(latest, installed), updatable: false }
}
