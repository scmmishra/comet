import type { ThreadPullRequest, ThreadSummary } from "@comet/protocol"
import { InFlight } from "../../platform/abort"
import { mainCheckout } from "../../platform/checkouts"
import { runGh } from "./gh"

const known = new Map<string, { readonly pr?: ThreadPullRequest; readonly at: number }>()
const failed = new Map<string, number>()
const inFlight = new InFlight<Map<string, ThreadPullRequest>>()
const keyOf = (repo: string, branch: string) => `${repo}\0${branch}`

export function forgetPullRequests() { known.clear(); failed.clear(); inFlight.clear() }

export async function sendThreads(project: string, list: () => Promise<ThreadSummary[]>, reply: (threads: ThreadSummary[]) => void) {
  const repo = mainCheckout(project)
  const attach = (threads: readonly ThreadSummary[]) => threads.map((t) => { const pr = t.branch && known.get(keyOf(repo, t.branch))?.pr; return pr ? { ...t, pr } : t })
  const threads = await list()
  reply(attach(threads))
  if (await readPullRequests(repo, threads)) reply(attach(await list()))
}

async function readPullRequests(repo: string, threads: readonly ThreadSummary[]): Promise<boolean> {
  const now = Date.now()
  if (now - (failed.get(repo) ?? -Infinity) < 60_000) return false
  const stale = [...new Set(threads.flatMap((t) => (t.branch && t.branch !== "HEAD" ? [t.branch] : [])))].filter((b) => { const f = known.get(keyOf(repo, b)); return !f || now - f.at > 10 * 60_000 })
  let learned = false
  for (let start = 0; start < stale.length; start += 50) {
    const branches = stale.slice(start, start + 50)
    const found = await inFlight.run(`${repo}\0${branches.join("\0")}`, () => queryBranches(repo, branches)).catch(() => undefined)
    if (!found) { failed.set(repo, now); return learned }
    for (const branch of branches) {
      const pr = found.get(branch)
      if (pr && known.get(keyOf(repo, branch))?.pr?.url !== pr.url) learned = true
      known.set(keyOf(repo, branch), { ...(pr ? { pr } : {}), at: now })
    }
  }
  return learned
}

async function queryBranches(repo: string, branches: string[]): Promise<Map<string, ThreadPullRequest>> {
  const fields = branches.map((b, i) => `b${i}: pullRequests(headRefName: ${JSON.stringify(b)}, first: 5, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { number title url isCrossRepository } }`)
  const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { defaultBranchRef { name } ${fields.join(" ")} } }`
  const { stdout, code, stopped } = await runGh(repo, ["api", "graphql", "-F", "owner={owner}", "-F", "name={repo}", "-f", `query=${query}`])
  if (stopped || code !== 0) throw new Error("gh could not read the pull requests")
  type Node = { number: number; title: string; url: string; isCrossRepository: boolean }
  const repository = (JSON.parse(stdout) as { data: { repository: Record<string, { nodes: Node[] }> & { defaultBranchRef: { name: string } | null } } }).data.repository
  const found = new Map<string, ThreadPullRequest>()
  branches.forEach((branch, i) => {
    if (branch === repository.defaultBranchRef?.name) return
    const nodes = repository[`b${i}`]?.nodes ?? [], pr = nodes.find((n) => !n.isCrossRepository) ?? nodes[0]
    if (pr) found.set(branch, { number: pr.number, title: pr.title, url: pr.url })
  })
  return found
}
