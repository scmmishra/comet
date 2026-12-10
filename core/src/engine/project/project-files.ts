import { abortError, InFlight } from "../../platform/abort"
import { git } from "../git/git"

/** How long a project's file list is reused. A search per keystroke then lists the files once. */
const LIST_TTL_MS = 5_000
/** Enough results to pick from, in the @ list or the file search. */
const MAX_RESULTS = 50
/** Bound cached project file lists so closed projects do not accumulate in memory. */
const MAX_CACHED_PROJECTS = 16

interface IndexedFile {
  readonly path: string
  readonly lower: string
  readonly name: string
  readonly depth: number
}

interface CacheEntry {
  readonly at: number
  readonly files: string[]
  indexed?: IndexedFile[]
}

const lists = new Map<string, CacheEntry>()
const inflightLists = new InFlight<CacheEntry>()

function buildIndex(paths: readonly string[]): IndexedFile[] {
  const out = new Array<IndexedFile>(paths.length)
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]!
    const lower = path.toLowerCase()
    const slash = lower.lastIndexOf("/")
    const name = slash < 0 ? lower : lower.slice(slash + 1)
    let depth = 1
    for (let j = 0; j < lower.length; j++) if (lower.charCodeAt(j) === 47) depth++
    out[i] = { path, lower, name, depth }
  }
  return out
}

function getCacheEntry(dir: string, signal?: AbortSignal): Promise<CacheEntry> {
  if (signal?.aborted) return Promise.reject(abortError("projectFiles"))
  const cached = lists.get(dir)
  if (cached && Date.now() - cached.at < LIST_TTL_MS) {
    lists.delete(dir)
    lists.set(dir, cached)
    return Promise.resolve(cached)
  }
  return inflightLists.run(
    dir,
    async (workSignal) => {
      // A name that ends in a slash is a repo inside the project, which is a folder. A file with a merge conflict is in the index once per side.
      const files = await git(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"], { signal: workSignal })
        .then((listed) => listed.split("\0").filter((path) => path && !path.endsWith("/")))
        .catch((error) => {
          // An aborted list is not an empty one, so it is never cached.
          if (workSignal.aborted) throw error
          return []
        })
      const entry: CacheEntry = { at: Date.now(), files }
      if (lists.size >= MAX_CACHED_PROJECTS) {
        const oldest = lists.keys().next().value
        if (oldest !== undefined) lists.delete(oldest)
      }
      lists.set(dir, entry)
      return entry
    },
    { signal, label: "projectFiles" },
  )
}

/**
 * The project's files, relative to its folder: what Git tracks and what it would add, so ignored
 * folders such as node_modules stay out. A folder that is not a Git repo has none. Once `signal` aborts,
 * it throws an `AbortError`.
 */
export async function projectFiles(dir: string, signal?: AbortSignal): Promise<string[]> {
  return (await getCacheEntry(dir, signal)).files
}

async function indexedProjectFiles(dir: string, signal?: AbortSignal): Promise<IndexedFile[]> {
  const entry = await getCacheEntry(dir, signal)
  entry.indexed ??= buildIndex(entry.files)
  return entry.indexed
}

interface RankedMatch {
  readonly path: string
  readonly rank: number
}

function compareMatch(a: RankedMatch, b: RankedMatch): number {
  return a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path)
}

/**
 * Files whose path matches `query`, best first: the file name equal to it, then starting with it, then
 * holding it, then the path holding it, then its letters in order. Shorter paths win a tie. An empty
 * query lists the shallowest files.
 */
export async function searchFiles(dir: string, query: string, signal?: AbortSignal): Promise<string[]> {
  const files = await indexedProjectFiles(dir, signal)
  const wanted = query.trim().toLowerCase()
  const top: RankedMatch[] = []

  // Maintain a bounded top-K sorted array so non-qualifying files are rejected in O(1)
  // integer comparisons instead of sorting all matches with ICU localeCompare.
  for (let i = 0; i < files.length; i++) {
    const file = files[i]!
    const rank = matchRank(file, wanted)
    if (rank === undefined) continue
    if (top.length === MAX_RESULTS) {
      const worst = top[MAX_RESULTS - 1]!
      if (rank > worst.rank || (rank === worst.rank && file.path.length > worst.path.length)) continue
      if (rank === worst.rank && file.path.length === worst.path.length && file.path.localeCompare(worst.path) >= 0) continue
    }
    const candidate: RankedMatch = { path: file.path, rank }
    let pos = top.length < MAX_RESULTS ? top.length : MAX_RESULTS - 1
    while (pos > 0 && compareMatch(candidate, top[pos - 1]!) < 0) {
      top[pos] = top[pos - 1]!
      pos--
    }
    top[pos] = candidate
  }

  return top.map((match) => match.path)
}

function matchRank(file: IndexedFile, query: string): number | undefined {
  if (!query) return file.depth
  const { name, lower } = file
  if (name === query) return 0
  if (name.startsWith(query)) return 1
  if (name.includes(query)) return 2
  if (lower.includes(query)) return 3
  let at = 0
  const qLen = query.length
  let target = query.charCodeAt(0)
  for (let i = 0; i < lower.length; i++) {
    if (lower.charCodeAt(i) === target) {
      at++
      if (at === qLen) return 4
      target = query.charCodeAt(at)
    }
  }
  return undefined
}
