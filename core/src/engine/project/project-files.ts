import { basename } from "node:path"
import { git } from "../git/git"

/** How long a project's file list is reused. A search per keystroke then lists the files once. */
const LIST_TTL_MS = 5_000
/** Enough results to pick from, in the @ list or the file search. */
const MAX_RESULTS = 50

const lists = new Map<string, { at: number; files: Promise<string[]> }>()

const abortError = () => Object.assign(new Error("projectFiles was aborted."), { name: "AbortError" })

/**
 * The project's files, relative to its folder: what Git tracks and what it would add, so ignored
 * folders such as node_modules stay out. A folder that is not a Git repo has none. Once `signal` aborts,
 * it throws an `AbortError`.
 */
export function projectFiles(dir: string, signal?: AbortSignal): Promise<string[]> {
  if (signal?.aborted) return Promise.reject(abortError())
  const cached = lists.get(dir)
  if (cached && Date.now() - cached.at < LIST_TTL_MS) {
    // The caller that started the list may abort it. Another caller then lists the files itself.
    const files = cached.files.catch((error: unknown) => {
      if (error instanceof Error && error.name === "AbortError" && !signal?.aborted) return projectFiles(dir, signal)
      throw error
    })
    // A cached list may be shared with other callers, so an abort only stops this one from waiting on it.
    return signal ? untilAborted(files, signal) : files
  }
  // A name that ends in a slash is a repo inside the project, which is a folder. A file with a merge conflict is in the index once per side.
  const entry = { at: Date.now(), files: Promise.resolve<string[]>([]) }
  entry.files = git(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"], { signal })
    .then((listed) => listed.split("\0").filter((path) => path && !path.endsWith("/")))
    .catch((error) => {
      // An aborted list is not an empty one, so it is never cached.
      if (signal?.aborted) {
        if (lists.get(dir) === entry) lists.delete(dir)
        throw error
      }
      return []
    })
  lists.set(dir, entry)
  return entry.files
}

/** `files`, or an `AbortError` as soon as `signal` aborts. */
function untilAborted(files: Promise<string[]>, signal: AbortSignal): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener("abort", onAbort, { once: true })
    files.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

/**
 * Files whose path matches `query`, best first: the file name equal to it, then starting with it, then
 * holding it, then the path holding it, then its letters in order. Shorter paths win a tie. An empty
 * query lists the shallowest files.
 */
export async function searchFiles(dir: string, query: string, signal?: AbortSignal): Promise<string[]> {
  const files = await projectFiles(dir, signal)
  const wanted = query.trim().toLowerCase()
  return files
    .flatMap((path) => {
      const rank = matchRank(path.toLowerCase(), wanted)
      return rank === undefined ? [] : [{ path, rank }]
    })
    .sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path))
    .slice(0, MAX_RESULTS)
    .map((match) => match.path)
}

function matchRank(path: string, query: string): number | undefined {
  if (!query) return path.split("/").length
  const name = basename(path)
  if (name === query) return 0
  if (name.startsWith(query)) return 1
  if (name.includes(query)) return 2
  if (path.includes(query)) return 3
  let at = 0
  for (const letter of path) if (letter === query[at]) at++
  return at === query.length ? 4 : undefined
}
