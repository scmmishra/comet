import type { ThreadPullRequest, ThreadSummary } from "@comet/protocol"
import { InFlight } from "../../platform/abort"
import { runGh } from "./gh"
import { mainCheckout } from "./worktrees"

const FRESH_MS = 10 * 60_000
const RETRY_MS = 60_000
const BRANCHES_PER_QUERY = 50
const PULL_REQUESTS_PER_BRANCH = 5

const known = new Map<string, { readonly pr?: ThreadPullRequest; readonly at: number }>()
const keyOf = (repo: string, branch: string) => `${repo}\0${branch}`
const failed = new Map<string, number>()
const inFlight = new InFlight<Map<string, ThreadPullRequest>>()

export async function sendThreads(project: string, list: () => Promise<ThreadSummary[]>, reply: (threads: ThreadSummary[]) => void) {
  const threads = await list()
  reply(withPullRequests(project, threads))
  if (await readPullRequests(project, threads)) reply(withPullRequests(project, await list()))
}

function withPullRequests(project: string, threads: readonly ThreadSummary[]): ThreadSummary[] {
  const repo = mainCheckout(project)
  return threads.map((thread) => {
    const pr = thread.branch && known.get(keyOf(repo, thread.branch))?.pr
    return pr ? { ...thread, pr } : thread
  })
}

async function readPullRequests(project: string, threads: readonly ThreadSummary[]): Promise<boolean> {
  const repo = mainCheckout(project)
  const now = Date.now()
  if (now - (failed.get(repo) ?? -Infinity) < RETRY_MS) return false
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

export function forgetPullRequests() {
  known.clear()
  failed.clear()
  inFlight.clear()
}

interface Connection {
  nodes: { number: number; title: string; url: string; isCrossRepository: boolean }[]
}

async function queryBranches(repo: string, branches: string[]): Promise<Map<string, ThreadPullRequest>> {
  const inflightKey = `${repo}\0${branches.join("\0")}`
  return inFlight.run(inflightKey, () => runQueryBranches(repo, branches))
}

async function runQueryBranches(repo: string, branches: string[]): Promise<Map<string, ThreadPullRequest>> {
  const fields = branches.map(
    (branch, index) => `b${index}: pullRequests(headRefName: ${JSON.stringify(branch)}, first: ${PULL_REQUESTS_PER_BRANCH}, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { number title url isCrossRepository } }`,
  )
  const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { defaultBranchRef { name } ${fields.join(" ")} } }`
  const { stdout: json, code, stopped } = await runGh(repo, ["api", "graphql", "-F", "owner={owner}", "-F", "name={repo}", "-f", `query=${query}`])
  if (stopped || code !== 0) throw new Error("gh could not read the pull requests")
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
