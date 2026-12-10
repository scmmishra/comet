import type { ThreadPullRequest, ThreadSummary } from "@comet/protocol"
import { spawn } from "../../platform/environment"
import { mainCheckout } from "./worktrees"

/** How long a branch's pull request, or its lack of one, stays known. The threads list is read often: on the start screen, the session menu and the palette. */
const FRESH_MS = 10 * 60_000
/** How long Comet waits to ask again about a repo `gh` failed on, such as one not on GitHub, or with the Mac offline. */
const RETRY_MS = 60_000
/** Branches asked about in one GraphQL query. */
const BRANCHES_PER_QUERY = 50
/** Pull requests read per branch, to find one from the repo itself among forks' pull requests from a branch of the same name. */
const PULL_REQUESTS_PER_BRANCH = 5
/** How long one `gh api graphql` batch may run before Comet stops it. */
const GH_TIMEOUT_MS = 10_000

/** What is known of each branch, by repo and branch. A branch with no pull request is known too, so it is not asked about again. */
const known = new Map<string, { readonly pr?: ThreadPullRequest; readonly at: number }>()
const keyOf = (repo: string, branch: string) => `${repo}\0${branch}`
/** When `gh` last failed, by repo. */
const failed = new Map<string, number>()
/** Deduplicates concurrent identical GraphQL batch requests. */
const inFlight = new Map<string, Promise<Map<string, ThreadPullRequest>>>()

/**
 * Sends a project's threads at once, with the pull requests already known, and again once `gh` finds one
 * it did not know. The second time it lists them again, since a rename may have come in while `gh` ran.
 */
export async function sendThreads(project: string, list: () => Promise<ThreadSummary[]>, reply: (threads: ThreadSummary[]) => void) {
  const threads = await list()
  reply(withPullRequests(project, threads))
  if (await readPullRequests(project, threads)) reply(withPullRequests(project, await list()))
}

/** The threads, each with the pull request of its branch when it is known. `project` names the repo. */
function withPullRequests(project: string, threads: readonly ThreadSummary[]): ThreadSummary[] {
  const repo = mainCheckout(project)
  return threads.map((thread) => {
    const pr = thread.branch && known.get(keyOf(repo, thread.branch))?.pr
    return pr ? { ...thread, pr } : thread
  })
}

/**
 * Asks GitHub, through `gh`, for the pull requests of the threads' branches that are not known or no longer
 * fresh. Resolves true when it learned a pull request. A failure, such as a repo not on GitHub or no `gh`,
 * learns nothing.
 */
async function readPullRequests(project: string, threads: readonly ThreadSummary[]): Promise<boolean> {
  const repo = mainCheckout(project)
  const now = Date.now()
  if (now - (failed.get(repo) ?? -Infinity) < RETRY_MS) return false
  // A detached HEAD has no branch to ask about.
  const stale = [...new Set(threads.flatMap((thread) => (thread.branch && thread.branch !== "HEAD" ? [thread.branch] : [])))].filter((branch) => {
    const found = known.get(keyOf(repo, branch))
    return !found || now - found.at > FRESH_MS
  })
  let learned = false
  for (let start = 0; start < stale.length; start += BRANCHES_PER_QUERY) {
    const branches = stale.slice(start, start + BRANCHES_PER_QUERY)
    const found = await queryBranches(repo, branches).catch(() => undefined)
    if (!found) {
      failed.set(repo, now)
      return learned
    }
    for (const branch of branches) {
      const pr = found.get(branch)
      if (pr && known.get(keyOf(repo, branch))?.pr?.url !== pr.url) learned = true
      known.set(keyOf(repo, branch), { ...(pr ? { pr } : {}), at: now })
    }
  }
  return learned
}

/** Forgets what is known, for tests. */
export function forgetPullRequests() {
  known.clear()
  failed.clear()
  inFlight.clear()
}

interface Connection {
  nodes: { number: number; title: string; url: string; isCrossRepository: boolean }[]
}

/**
 * One query for many branches, each under its own alias. The default branch gets no pull request: forks
 * open pull requests from theirs, such as `develop`, so it would match a stranger's. A pull request from
 * the repo itself wins over a fork's from a branch of the same name.
 */
async function queryBranches(repo: string, branches: string[]): Promise<Map<string, ThreadPullRequest>> {
  const inflightKey = `${repo}\0${branches.join("\0")}`
  const existing = inFlight.get(inflightKey)
  if (existing) return existing
  const promise = runQueryBranches(repo, branches).finally(() => {
    if (inFlight.get(inflightKey) === promise) inFlight.delete(inflightKey)
  })
  inFlight.set(inflightKey, promise)
  return promise
}

async function runQueryBranches(repo: string, branches: string[]): Promise<Map<string, ThreadPullRequest>> {
  const fields = branches.map(
    (branch, index) => `b${index}: pullRequests(headRefName: ${JSON.stringify(branch)}, first: ${PULL_REQUESTS_PER_BRANCH}, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { number title url isCrossRepository } }`,
  )
  const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { defaultBranchRef { name } ${fields.join(" ")} } }`
  // gh fills in {owner} and {repo} from the repo of the folder it runs in.
  const child = spawn(["gh", "api", "graphql", "-F", "owner={owner}", "-F", "name={repo}", "-f", `query=${query}`], { cwd: repo, stdout: "pipe", stderr: "ignore" })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      child.kill()
    } catch {
      // Child already exited.
    }
  }, GH_TIMEOUT_MS)
  timer.unref()
  let json: string
  let code: number
  try {
    ;[json, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  } finally {
    clearTimeout(timer)
  }
  if (timedOut || code !== 0) throw new Error("gh could not read the pull requests")
  const repository = (JSON.parse(json) as { data: { repository: Record<string, Connection> & { defaultBranchRef: { name: string } | null } } }).data.repository
  const found = new Map<string, ThreadPullRequest>()
  branches.forEach((branch, index) => {
    if (branch === repository.defaultBranchRef?.name) return
    const nodes = repository[`b${index}`]?.nodes ?? []
    const pr = nodes.find((node) => !node.isCrossRepository) ?? nodes[0]
    if (pr) found.set(branch, { number: pr.number, title: pr.title, url: pr.url })
  })
  return found
}
