import { basename } from "node:path"
import type { Space } from "@comet/protocol"
import { InFlight } from "../../platform/abort"
import { uncommittedCounts } from "./checkpoints"
import { git } from "./git"
import { spawn } from "../../platform/environment"
import { mainCheckout } from "./worktrees"

/** How long a branch's pull request stays fresh in memory. */
const PR_FRESH_MS = 60_000
/** How long Comet waits to ask again about a repo whose `gh` lookup failed or timed out. */
const PR_RETRY_MS = 60_000
/** How long one `gh pr view` invocation may run before Comet stops it. */
const GH_TIMEOUT_MS = 10_000

const prCache = new Map<string, { readonly pr?: NonNullable<Space["pr"]>; readonly at: number }>()
const prFailed = new Map<string, number>()
const prInFlight = new InFlight<NonNullable<Space["pr"]> | undefined>()
const keyOf = (root: string, branch: string) => `${root}\0${branch}`

/** Tracks the latest local Space snapshot sent per directory so a slow `gh` PR lookup never overwrites newer counts. */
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

/** Forgets cached Space pull request lookups, for tests. */
export function forgetSpacePullRequests() {
  prCache.clear()
  prFailed.clear()
  prInFlight.clear()
  latestSpaces.clear()
}

/** A part that fails gives undefined, so each part of the card fails on its own. */
const part = <T>(read: Promise<T>): Promise<T | undefined> => read.catch(() => undefined)
const gitOutput = (dir: string, args: string[], signal?: AbortSignal) => part(git(dir, args, { signal }).then((output) => output.trim()))

/** The branch checked out in `dir`, or undefined outside a Git repo or on a detached HEAD. */
export const currentBranch = async (dir: string): Promise<string | undefined> => (await gitOutput(dir, ["branch", "--show-current"])) || undefined

/** Reads local Git state without running `gh`. Null outside a Git repo, or once `signal` aborts. */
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

/** Reads what the Space card shows, or null outside a Git repo. A missing `gh` only hides the PR. */
export async function readSpace(dir: string, signal?: AbortSignal): Promise<Space | null> {
  const local = await readLocalSpace(dir, signal)
  if (!local) return null
  if (!local.branch) return local.space
  const pr = await part(fetchPullRequest(local.space.root))
  return { ...local.space, ...(pr ? { pr } : {}) }
}

/**
 * Sends local Git space state at once (with any cached PR), then refreshes GitHub PR status
 * asynchronously and sends an update if the PR changed. Once `signal` aborts, it sends nothing more.
 */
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
  // If a newer sendSpace for the same target already updated (or switched branch / left the repo), do not overwrite it.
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

/** The branch's pull request, from `gh`. Returns undefined when the branch has no PR, or throws `GhLookupError` when `gh` fails or times out. */
async function fetchPullRequest(root: string, signal?: AbortSignal): Promise<NonNullable<Space["pr"]> | undefined> {
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    const child = spawn(["gh", "pr", "view", "--json", "number,title,url,state,isDraft,statusCheckRollup"], { cwd: root, stdout: "pipe", stderr: "ignore" })
    const kill = () => {
      try {
        child.kill()
      } catch {
        // Child already exited.
      }
    }
    if (signal) {
      onAbort = kill
      if (signal.aborted) kill()
      else signal.addEventListener("abort", onAbort, { once: true })
    }
    timer = setTimeout(() => {
      timedOut = true
      kill()
    }, GH_TIMEOUT_MS)
    timer.unref()
    const [json, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    if (timedOut || signal?.aborted || code === 127) throw new GhLookupError("gh did not answer")
    if (code !== 0) return undefined
    const pr = JSON.parse(json) as GhPullRequest
    const checks = { passed: 0, failed: 0, pending: 0 }
    for (const check of pr.statusCheckRollup ?? []) {
      // Check runs report a conclusion. Commit statuses report a state.
      const outcome = (check.conclusion || check.state || "").toUpperCase()
      if (outcome === "SUCCESS" || outcome === "NEUTRAL" || outcome === "SKIPPED") checks.passed++
      else if (outcome === "FAILURE" || outcome === "ERROR" || outcome === "TIMED_OUT" || outcome === "CANCELLED" || outcome === "ACTION_REQUIRED") checks.failed++
      else checks.pending++
    }
    return { number: pr.number, title: pr.title, url: pr.url, state: pr.state, draft: pr.isDraft, checks }
  } catch (error) {
    if (error instanceof GhLookupError) throw error
    throw new GhLookupError(error instanceof Error ? error.message : String(error))
  } finally {
    clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener("abort", onAbort)
  }
}
