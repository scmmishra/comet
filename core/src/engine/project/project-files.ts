import QuickLRU from "quick-lru"
import { abortError, InFlight } from "../../platform/abort"
import { git } from "../git/git"

const lists = new QuickLRU<string, { readonly at: number; readonly files: string[] }>({ maxSize: 16 }), inflightLists = new InFlight<string[]>()

export function projectFiles(dir: string, signal?: AbortSignal): Promise<string[]> {
  if (signal?.aborted) return Promise.reject(abortError("projectFiles"))
  const cached = lists.get(dir)
  if (cached && Date.now() - cached.at < 5_000) return Promise.resolve(cached.files)
  return inflightLists.run(dir, async (ws) => {
    const files = await git(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"], { signal: ws })
      .then((out) => out.split("\0").filter((p) => p && !p.endsWith("/")))
      // An aborted list is not an empty one, so it is never cached.
      .catch((e) => { if (ws.aborted) throw e; return [] })
    lists.set(dir, { at: Date.now(), files })
    return files
  }, { signal, label: "projectFiles" })
}

export async function listFiles(dir: string, previousStamp?: string, signal?: AbortSignal): Promise<{ readonly paths: readonly string[]; readonly stamp: string; readonly unchanged?: boolean }> {
  const paths = await projectFiles(dir, signal), stamp = Bun.hash(paths.join("\0")).toString(16)
  return stamp === previousStamp ? { paths: [], stamp, unchanged: true } : { paths, stamp }
}

export async function searchFiles(dir: string, query: string, signal?: AbortSignal): Promise<string[]> {
  const wanted = query.trim().toLowerCase(), ranked: { readonly path: string; readonly rank: number }[] = []
  for (const path of await projectFiles(dir, signal)) { const rank = matchRank(path, wanted); if (rank !== undefined) ranked.push({ path, rank }) }
  return ranked.sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path)).slice(0, 50).map((m) => m.path)
}

function matchRank(path: string, query: string): number | undefined {
  if (!query) return path.split("/").length
  const lower = path.toLowerCase(), name = lower.slice(lower.lastIndexOf("/") + 1)
  if (name === query) return 0
  if (name.startsWith(query)) return 1
  if (name.includes(query)) return 2
  if (lower.includes(query)) return 3
  let at = 0
  for (let i = 0; i < lower.length; i++) if (lower.charCodeAt(i) === query.charCodeAt(at) && ++at === query.length) return 4
  return undefined
}
