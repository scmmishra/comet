import type { AgentVersion } from "@comet/protocol"
import { isNewer } from "../../platform/versions"

export interface Release {
  readonly version: string
  readonly url: string
  readonly sha512: string
}

export const RELEASE_PLATFORM = "darwin-arm64"

const MANIFEST = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json"
const LOOKUP_TIMEOUT_MS = 10_000

export const MIN_VERSION = "1.5.1"

const VERSION = /^\d+\.\d+\.\d+$/
const SHA512 = /^[a-f0-9]{128}$/i
const archiveUrl = (version: string) => new RegExp(`^https://storage\\.googleapis\\.com/antigravity-public/antigravity-cli/${version.replaceAll(".", "\\.")}-\\d+/darwin-arm/cli_mac_arm64\\.tar\\.gz$`)

export function parseRelease(manifest: unknown): Release | undefined {
  if (typeof manifest !== "object" || manifest === null) return undefined
  const { version, url, sha512 } = manifest as Record<string, unknown>
  if (typeof version !== "string" || typeof url !== "string" || typeof sha512 !== "string") return undefined
  if (!VERSION.test(version) || isNewer(MIN_VERSION, version) || !archiveUrl(version).test(url) || !SHA512.test(sha512)) return undefined
  return { version, url, sha512: sha512.toLowerCase() }
}

interface LookupOptions {
  readonly signal?: AbortSignal
  readonly fetcher?: (url: string, init: RequestInit) => Promise<Response>
}

export async function latestRelease({ signal, fetcher = fetch }: LookupOptions = {}): Promise<Release> {
  const stopped = AbortSignal.any([AbortSignal.timeout(LOOKUP_TIMEOUT_MS), ...(signal ? [signal] : [])])
  const response = await fetcher(MANIFEST, { signal: stopped }).catch(() => undefined)
  signal?.throwIfAborted()
  const release = response?.ok ? parseRelease(await response.json().catch(() => undefined)) : undefined
  if (!release) throw new Error("Comet could not read the newest Antigravity release from Google. Check the network connection, then try again.")
  return release
}

export async function checkForUpdate(installed: string, updatable: boolean, options: LookupOptions = {}): Promise<AgentVersion> {
  const latest = await latestRelease(options).then(
    (release) => release.version,
    () => undefined,
  )
  return { installed, ...(latest ? { latest } : {}), updateAvailable: !!latest && isNewer(latest, installed), updatable }
}
