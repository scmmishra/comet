import type { Space } from "@comet/protocol"
import QuickLRU from "quick-lru"
import { basename } from "node:path"
import { InFlight } from "../../platform/abort"
import { mainCheckout } from "../../platform/checkouts"
import { uncommittedCounts } from "./checkpoints"
import { runGh } from "./gh"
import { git } from "./git"

const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]), FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"])
// A slow `gh` PR lookup must never overwrite newer Space counts.
type LatestSpace = { readonly gen: number; readonly branch?: string; readonly space: Space | null; readonly reply: (space: Space | null) => void; readonly pr?: NonNullable<Space["pr"]> }
const prCache = new Map<string, { readonly pr?: NonNullable<Space["pr"]>; readonly at: number }>(), prFailed = new Map<string, number>()
const prInFlight = new InFlight<NonNullable<Space["pr"]> | undefined>(), latestSpaces = new QuickLRU<string, LatestSpace>({ maxSize: 64 })
let nextSpaceGen = 0

export function forgetSpacePullRequests() { prCache.clear(); prFailed.clear(); prInFlight.clear(); latestSpaces.clear() }
const part = <T>(read: Promise<T>): Promise<T | undefined> => read.catch(() => undefined)
const gitOutput = (dir: string, args: string[], signal?: AbortSignal) => part(git(dir, args, { signal }).then((o) => o.trim()))
export const currentBranch = async (dir: string): Promise<string | undefined> => (await gitOutput(dir, ["branch", "--show-current"])) || undefined

async function readLocalSpace(dir: string, signal?: AbortSignal): Promise<{ readonly space: Space; readonly branch?: string } | null> {
  const root = await gitOutput(dir, ["rev-parse", "--show-toplevel"], signal)
  if (!root || signal?.aborted) return null
  const [branch, sha, changes, counts] = await Promise.all([
    gitOutput(root, ["branch", "--show-current"], signal), gitOutput(root, ["rev-parse", "--short", "HEAD"], signal),
    part(uncommittedCounts(dir, signal)), gitOutput(root, ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"], signal),
  ])
  if (signal?.aborted) return null
  const main = mainCheckout(dir), [behind, ahead] = counts ? counts.split(/\s+/).map(Number) : []
  return {
    branch: branch || undefined,
    space: { name: basename(root), root, branch: branch || (sha ? `detached at ${sha}` : "no commits yet"), ...(main !== dir ? { worktree: { main } } : {}), ...(counts ? { upstream: { ahead: ahead ?? 0, behind: behind ?? 0 } } : {}), ...(changes ? { changes } : {}) },
  }
}

export async function readSpace(dir: string, signal?: AbortSignal): Promise<Space | null> {
  const local = await readLocalSpace(dir, signal)
  if (!local) return null
  const pr = local.branch ? await part(fetchPullRequest(local.space.root)) : undefined
  return { ...local.space, ...(pr ? { pr } : {}) }
}

export async function sendSpace(dir: string, reply: (space: Space | null) => void, signal?: AbortSignal): Promise<void> {
  const local = await readLocalSpace(dir, signal)
  if (signal?.aborted) return
  const gen = ++nextSpaceGen
  if (!local || !local.branch) { latestSpaces.set(dir, { gen, space: local?.space ?? null, reply }); reply(local?.space ?? null); return }
  const { root } = local.space, key = `${root}\0${local.branch}`, now = Date.now(), cached = prCache.get(key), initialPr = cached?.pr
  latestSpaces.set(dir, { gen, branch: local.branch, space: local.space, reply, ...(initialPr ? { pr: initialPr } : {}) })
  reply({ ...local.space, ...(initialPr ? { pr: initialPr } : {}) })
  if ((cached && now - cached.at <= 60_000) || now - (prFailed.get(root) ?? -Infinity) < 60_000) return
  const pr = await prInFlight.run(key, (ws) => fetchPullRequest(root, ws).then(
    (found) => { prCache.set(key, { ...(found ? { pr: found } : {}), at: Date.now() }); return found },
    () => { if (!ws.aborted) prFailed.set(root, Date.now()); return undefined },
  ), { signal, label: "space pull request" }).catch(() => null)
  if (pr === null) return
  const superseded = () => { const c = latestSpaces.get(dir); return !!c && c.gen !== gen && (!c.space || c.branch !== local.branch || Bun.deepEquals(pr, c.pr) || c.reply === reply) }
  if (signal?.aborted || Bun.deepEquals(pr, initialPr) || superseded()) return
  if ((await gitOutput(root, ["branch", "--show-current"], signal)) !== local.branch || signal?.aborted || superseded()) return
  const current = latestSpaces.get(dir)
  reply({ ...(current?.space && current.branch === local.branch ? current.space : local.space), ...(pr ? { pr } : {}) })
}

async function fetchPullRequest(root: string, signal?: AbortSignal): Promise<NonNullable<Space["pr"]> | undefined> {
  const { stdout, code, stopped } = await runGh(root, ["pr", "view", "--json", "number,title,url,state,isDraft,statusCheckRollup"], signal)
  if (stopped || code === 127) throw new Error("gh did not answer")
  if (code !== 0) return undefined
  const pr = JSON.parse(stdout) as { number: number; title: string; url: string; state: "OPEN" | "CLOSED" | "MERGED"; isDraft: boolean; statusCheckRollup?: Array<{ conclusion?: string; state?: string }> }
  const checks = { passed: 0, failed: 0, pending: 0 }
  for (const c of pr.statusCheckRollup ?? []) { const o = (c.conclusion || c.state || "").toUpperCase(); checks[PASSED.has(o) ? "passed" : FAILED.has(o) ? "failed" : "pending"]++ }
  return { number: pr.number, title: pr.title, url: pr.url, state: pr.state, draft: pr.isDraft, checks }
}
