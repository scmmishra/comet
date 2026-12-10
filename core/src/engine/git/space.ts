import { basename } from "node:path"
import type { Space } from "@comet/protocol"
import { InFlight } from "../../platform/abort"
import { uncommittedCounts } from "./checkpoints"
import { runGh } from "./gh"
import { git } from "./git"
import { mainCheckout } from "./worktrees"

const PR_FRESH_MS = 60_000
const PR_RETRY_MS = 60_000

const prCache = new Map<string, { readonly pr?: NonNullable<Space["pr"]>; readonly at: number }>()
const prFailed = new Map<string, number>()
const prInFlight = new InFlight<NonNullable<Space["pr"]> | undefined>()
const keyOf = (root: string, branch: string) => `${root}\0${branch}`

// A slow `gh` PR lookup must never overwrite newer Space counts.
interface LatestSpace {
  readonly gen: number
  readonly branch?: string
  readonly space: Space | null
  readonly reply: (space: Space | null) => void
  readonly pr?: NonNullable<Space["pr"]>
}
const MAX_TRACKED_DIRS = 64
let nextSpaceGen = 0
const latestSpaces = new Map<string, LatestSpace>()

function recordLatestSpace(dir: string, entry: LatestSpace) {
  if (latestSpaces.has(dir)) latestSpaces.delete(dir)
  else if (latestSpaces.size >= MAX_TRACKED_DIRS) {
    const oldest = latestSpaces.keys().next().value
    if (oldest !== undefined) latestSpaces.delete(oldest)
  }
  latestSpaces.set(dir, entry)
}

export function forgetSpacePullRequests() {
  prCache.clear()
  prFailed.clear()
  prInFlight.clear()
  latestSpaces.clear()
}

const part = <T>(read: Promise<T>): Promise<T | undefined> => read.catch(() => undefined)
const gitOutput = (dir: string, args: string[], signal?: AbortSignal) => part(git(dir, args, { signal }).then((output) => output.trim()))

export const currentBranch = async (dir: string): Promise<string | undefined> => (await gitOutput(dir, ["branch", "--show-current"])) || undefined

async function readLocalSpace(dir: string, signal?: AbortSignal): Promise<{ readonly space: Space; readonly branch?: string } | null> {
  const root = await gitOutput(dir, ["rev-parse", "--show-toplevel"], signal)
  if (!root || signal?.aborted) return null
  const [branch, sha, changes, counts] = await Promise.all([
    gitOutput(root, ["branch", "--show-current"], signal),
    gitOutput(root, ["rev-parse", "--short", "HEAD"], signal),
    part(uncommittedCounts(dir, signal)),
    gitOutput(root, ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"], signal),
  ])
  if (signal?.aborted) return null
  const main = mainCheckout(dir)
  return {
    branch: branch || undefined,
    space: {
      name: basename(root),
      root,
      branch: branch || (sha ? `detached at ${sha}` : "no commits yet"),
      ...(main !== dir ? { worktree: { main } } : {}),
      ...(counts ? { upstream: parseCounts(counts) } : {}),
      ...(changes ? { changes } : {}),
    },
  }
}

export async function readSpace(dir: string, signal?: AbortSignal): Promise<Space | null> {
  const local = await readLocalSpace(dir, signal)
  if (!local) return null
  if (!local.branch) return local.space
  const pr = await part(fetchPullRequest(local.space.root))
  return { ...local.space, ...(pr ? { pr } : {}) }
}

export async function sendSpace(dir: string, reply: (space: Space | null) => void, signal?: AbortSignal): Promise<void> {
  const local = await readLocalSpace(dir, signal)
  if (signal?.aborted) return
  const gen = ++nextSpaceGen
  if (!local) {
    recordLatestSpace(dir, { gen, space: null, reply })
    reply(null)
    return
  }
  if (!local.branch) {
    recordLatestSpace(dir, { gen, space: local.space, reply })
    reply(local.space)
    return
  }
  const { root } = local.space
  const key = keyOf(root, local.branch)
  const now = Date.now()
  const cached = prCache.get(key)
  const initialPr = cached?.pr
  recordLatestSpace(dir, { gen, branch: local.branch, space: local.space, reply, ...(initialPr ? { pr: initialPr } : {}) })
  reply({ ...local.space, ...(initialPr ? { pr: initialPr } : {}) })

  const stale = !cached || now - cached.at > PR_FRESH_MS
  const cooled = now - (prFailed.get(root) ?? -Infinity) >= PR_RETRY_MS
  if (!stale || !cooled) return

  let pr: NonNullable<Space["pr"]> | undefined
  try {
    pr = await prInFlight.run(
      key,
      (workSignal) =>
        fetchPullRequest(root, workSignal).then(
          (found) => {
            prCache.set(key, { ...(found ? { pr: found } : {}), at: Date.now() })
            return found
          },
          () => {
            if (!workSignal.aborted) prFailed.set(root, Date.now())
            return undefined
          },
        ),
      { signal, label: "space pull request" },
    )
  } catch {
    return
  }
  if (signal?.aborted || samePr(pr, initialPr)) return
  const latest = latestSpaces.get(dir)
  if (latest && latest.gen !== gen) {
    if (!latest.space || latest.branch !== local.branch || samePr(pr, latest.pr)) return
    if (latest.reply === reply) return
  }
  const branchNow = await gitOutput(root, ["branch", "--show-current"], signal)
  if (signal?.aborted || branchNow !== local.branch) return
  const current = latestSpaces.get(dir)
  if (current && current.gen !== gen && (!current.space || current.branch !== local.branch || samePr(pr, current.pr) || current.reply === reply)) return
  const baseSpace = current?.space && current.branch === local.branch ? current.space : local.space
  reply({ ...baseSpace, ...(pr ? { pr } : {}) })
}

function samePr(a: Space["pr"], b: Space["pr"]): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.number === b.number &&
    a.title === b.title &&
    a.url === b.url &&
    a.state === b.state &&
    a.draft === b.draft &&
    a.checks.passed === b.checks.passed &&
    a.checks.failed === b.checks.failed &&
    a.checks.pending === b.checks.pending
  )
}

function parseCounts(counts: string): NonNullable<Space["upstream"]> {
  const [behind, ahead] = counts.split(/\s+/).map(Number)
  return { ahead: ahead ?? 0, behind: behind ?? 0 }
}

interface GhPullRequest {
  number: number
  title: string
  url: string
  state: "OPEN" | "CLOSED" | "MERGED"
  isDraft: boolean
  statusCheckRollup?: Array<{ conclusion?: string; status?: string; state?: string }>
}

class GhLookupError extends Error {}

async function fetchPullRequest(root: string, signal?: AbortSignal): Promise<NonNullable<Space["pr"]> | undefined> {
  try {
    const { stdout: json, code, stopped } = await runGh(root, ["pr", "view", "--json", "number,title,url,state,isDraft,statusCheckRollup"], signal)
    if (stopped || code === 127) throw new GhLookupError("gh did not answer")
    if (code !== 0) return undefined
    const pr = JSON.parse(json) as GhPullRequest
    const checks = { passed: 0, failed: 0, pending: 0 }
    for (const check of pr.statusCheckRollup ?? []) {
      const outcome = (check.conclusion || check.state || "").toUpperCase()
      if (outcome === "SUCCESS" || outcome === "NEUTRAL" || outcome === "SKIPPED") checks.passed++
      else if (outcome === "FAILURE" || outcome === "ERROR" || outcome === "TIMED_OUT" || outcome === "CANCELLED" || outcome === "ACTION_REQUIRED") checks.failed++
      else checks.pending++
    }
    return { number: pr.number, title: pr.title, url: pr.url, state: pr.state, draft: pr.isDraft, checks }
  } catch (error) {
    if (error instanceof GhLookupError) throw error
    throw new GhLookupError(error instanceof Error ? error.message : String(error))
  }
}
