import { existsSync } from "node:fs"
import { join } from "node:path"
import QuickLRU from "quick-lru"
import { abortError, InFlight } from "../../platform/abort"
import { git, GitError } from "../git/git"

const SUBMODULE = "160000 "
const lists = new QuickLRU<string, { readonly at: number; readonly read: number; readonly files: string[] }>({ maxSize: 16 }), inflightLists = new InFlight<string[]>()
let reads = 0

/** The files in the folder that Git does not ignore. A folder outside Git has none. A `fresh` list is never an earlier one. */
export function projectFiles(dir: string, { fresh = false, signal }: { readonly fresh?: boolean; readonly signal?: AbortSignal } = {}): Promise<string[]> {
  if (signal?.aborted) return Promise.reject(abortError("projectFiles"))
  const cached = lists.get(dir)
  if (!fresh && cached && Date.now() - cached.at < 5_000) return Promise.resolve(cached.files)
  return inflightLists.run(dir, async (ws) => {
    const at = Date.now(), read = ++reads, files = await readFiles(dir, ws)
    // A fresh read can overtake one that began before it.
    if ((lists.get(dir)?.read ?? 0) < read) lists.set(dir, { at, read, files })
    return files
  }, { signal, fresh, label: "projectFiles" })
}

async function readFiles(dir: string, signal: AbortSignal): Promise<string[]> {
  const out = await git(dir, ["ls-files", "-z", "-t", "--stage", "--cached", "--others", "--deleted", "--exclude-standard"], { signal, env: { LC_ALL: "C" } }).catch((error) => {
    // Git has one exit code for every fatal error, so only its words, in English, tell a folder outside Git from a broken repo.
    if (error instanceof GitError && error.message.includes("not a git repository (or any")) return ""
    throw error
  })
  const files = new Set<string>(), gone = new Set<string>()
  for (const entry of out.split("\0")) {
    // `? <path>` is an untracked file, and `<tag> <mode> <hash> <stage>\t<path>` one in the index. A conflicted file has an entry for each stage.
    const tag = entry[0], untracked = tag === "?", path = entry.slice(untracked ? 2 : entry.indexOf("\t") + 1)
    if (!path || path.endsWith("/") || (!untracked && entry.startsWith(SUBMODULE, 2))) continue
    if (tag === "R" || (tag === "S" && !existsSync(join(dir, path)))) gone.add(path)
    files.add(path)
  }
  return [...files].filter((path) => !gone.has(path))
}

export async function listFiles(dir: string, previousStamp?: string, signal?: AbortSignal): Promise<{ readonly paths: readonly string[]; readonly stamp: string; readonly unchanged?: boolean }> {
  const paths = await projectFiles(dir, { fresh: true, signal }), stamp = Bun.hash(paths.join("\0")).toString(16)
  return stamp === previousStamp ? { paths: [], stamp, unchanged: true } : { paths, stamp }
}

export async function searchFiles(dir: string, query: string, signal?: AbortSignal): Promise<string[]> {
  const wanted = query.trim().toLowerCase(), ranked: { readonly path: string; readonly rank: number }[] = []
  for (const path of await projectFiles(dir, { signal })) { const rank = matchRank(path, wanted); if (rank !== undefined) ranked.push({ path, rank }) }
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
