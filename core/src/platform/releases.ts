import type { CoreUpdate } from "@comet/protocol"
import { isNewer } from "./versions"

export const LATEST_RELEASE = "https://api.github.com/repos/scmmishra/comet/releases/latest"
const RELEASE_PAGE = "https://github.com/scmmishra/comet/releases/tag/"
const TAG = /^v(\d+\.\d+\.\d+)$/
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const TIMEOUT_MS = 10_000

export interface ReleaseSource {
  readonly url: string
  readonly fetcher?: (url: string, init: RequestInit) => Promise<Response>
  readonly timeoutMs?: number
  readonly now?: () => number
}

// After an update, an app may run beside a core from before it, which still finds the new version newer than itself.
export const updateFor = (app: string, update: CoreUpdate | undefined) => (update && SEMVER.test(app) && !isNewer(update.version, app) ? undefined : update)

/** Asks for the latest release now and then once a day, and tells `changed` when the update it knows changes. Returns what stops it. */
export function watchReleases(installed: string, changed: (update: CoreUpdate | undefined) => void, { url, fetcher = fetch, timeoutMs = TIMEOUT_MS, now = Date.now }: ReleaseSource): () => void {
  const stopped = new AbortController()
  let known: string | undefined, checkedAt = Number.NEGATIVE_INFINITY
  const check = async () => {
    const res = await fetcher(url, { headers: { accept: "application/vnd.github+json", "user-agent": "Comet" }, signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(timeoutMs)]) })
    if (!res.ok) return
    const { tag_name: tag, draft, prerelease } = (await res.json()) as { tag_name?: unknown; draft?: unknown; prerelease?: unknown }
    if (stopped.signal.aborted) return
    checkedAt = now()
    const latest = draft || prerelease ? undefined : TAG.exec(String(tag))?.[1]
    const version = latest && isNewer(latest, installed) ? latest : undefined
    if (version === known) return
    known = version
    changed(version ? { version, url: `${RELEASE_PAGE}v${version}` } : undefined)
  }
  // A Mac sleeps through a timer of a day, so each hour looks at the clock. A check that failed, such as one at login before the network is up, runs again then.
  const checkIfDue = () => { if (now() - checkedAt >= DAY_MS) void check().catch(() => {}) }
  checkIfDue()
  const timer = setInterval(checkIfDue, HOUR_MS)
  return () => { clearInterval(timer); stopped.abort() }
}
