import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test"
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ThreadSummary } from "@comet/protocol"
import { forgetPullRequests, sendThreads } from "./pull-requests"
import { tempFolder } from "../../test-support"

const path = process.env.PATH
let bin: string
let repo: string

/**
 * A `gh` that answers every query with `answer`, or fails without one, and counts its runs in a file beside it.
 * It keeps the last argument, the query, in another. With `code`, it prints the answer and fails, as `gh` does
 * when GraphQL reports an error.
 */
function fakeGh(answer?: object, code = 0) {
  writeFileSync(join(bin, "answer.json"), JSON.stringify(answer ?? {}))
  const reply = answer ? `cat "${join(bin, "answer.json")}"\nexit ${code}` : "exit 1"
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho run >> "${join(bin, "runs")}"\nfor last; do :; done\nprintf '%s' "$last" > "${join(bin, "query")}"\n${reply}\n`)
  chmodSync(join(bin, "gh"), 0o755)
}
const runs = () => (existsSync(join(bin, "runs")) ? readFileSync(join(bin, "runs"), "utf8").trim().split("\n").length : 0)

const thread = (id: string, branch?: string): ThreadSummary => ({ id, agent: "claude", title: id, ...(branch ? { branch } : {}), updatedAt: 0, project: repo })
const pr = (number: number, isCrossRepository = false) => ({ number, title: `PR ${number}`, url: `https://github.com/me/web/pull/${number}`, isCrossRepository })
const answer = (branches: Record<string, object[]>, defaultBranch: string | null = "main") => ({ data: { repository: { defaultBranchRef: defaultBranch === null ? null : { name: defaultBranch }, ...Object.fromEntries(Object.entries(branches).map(([alias, nodes]) => [alias, { nodes }])) } } })

/** What `sendThreads` sends for `threads`, each time it sends them. */
async function sent(threads: ThreadSummary[], list = async () => threads) {
  const replies: ThreadSummary[][] = []
  await sendThreads(repo, list, (found) => replies.push(found))
  return replies
}

beforeEach(() => {
  forgetPullRequests()
  bin = tempFolder("gh")
  repo = tempFolder("repo")
  process.env.PATH = `${bin}:${path}`
})
afterEach(() => {
  process.env.PATH = path
  setSystemTime()
})

/** Ten minutes, after which what is known of a branch is asked about again. */
const FRESH_MS = 10 * 60_000

test("sends the threads at once, then again with each branch's pull request, but none for the default branch, which forks open theirs from", async () => {
  fakeGh(answer({ b0: [pr(7)], b1: [pr(9, true)] }, "develop"))
  const threads = [thread("a", "feat/search"), thread("b", "develop"), thread("c")]
  const [first, second] = await sent(threads)
  expect(first).toEqual(threads)
  expect(second!.map((t) => t.pr)).toEqual([{ number: 7, title: "PR 7", url: "https://github.com/me/web/pull/7" }, undefined, undefined])
  // gh is asked about each branch under its own alias.
  const query = readFileSync(join(bin, "query"), "utf8")
  expect(query).toContain('b0: pullRequests(headRefName: "feat/search", first: 5')
  expect(query).toContain('b1: pullRequests(headRefName: "develop", first: 5')
})

test("lists the threads again for the second send, so a rename made while gh ran stays", async () => {
  fakeGh(answer({ b0: [pr(7)] }))
  let title = "Before"
  const replies = await sent([], async () => {
    const listed = [{ ...thread("a", "feat"), title }]
    title = "Renamed"
    return listed
  })
  expect(replies.map((threads) => threads[0]!.title)).toEqual(["Before", "Renamed"])
})

test("prefers the repo's own pull request to a fork's from a branch of the same name", async () => {
  fakeGh(answer({ b0: [pr(12, true), pr(5)] }))
  expect((await sent([thread("a", "fix")]))[1]![0]!.pr?.number).toBe(5)
})

test("sends the known pull requests at once, and asks about a branch once while they are fresh, a branch with no pull request too", async () => {
  fakeGh(answer({ b0: [pr(7)], b1: [] }))
  await sent([thread("a", "feat"), thread("b", "spike")])
  const again = await sent([thread("a", "feat"), thread("b", "spike")])
  expect(again).toHaveLength(1)
  expect(again[0]![0]!.pr?.number).toBe(7)
  expect(runs()).toBe(1)
})

test("sends the threads once when gh fails, and waits before it asks about that repo again", async () => {
  fakeGh()
  expect(await sent([thread("a", "feat")])).toEqual([[thread("a", "feat")]])
  expect(await sent([thread("b", "other")])).toHaveLength(1)
  expect(runs()).toBe(1)
})

test("asks again about a repo a minute after gh failed on it", async () => {
  setSystemTime(new Date(1_000_000))
  fakeGh()
  await sent([thread("a", "feat")])
  fakeGh(answer({ b0: [pr(7)] }))
  setSystemTime(new Date(1_000_000 + 60_001))
  expect((await sent([thread("a", "feat")]))[1]![0]!.pr?.number).toBe(7)
})

test("sends the threads once when gh finds no pull request, or no branch to ask about", async () => {
  fakeGh(answer({ b0: [] }))
  expect(await sent([thread("a", "feat")])).toHaveLength(1)
  // A thread on a detached HEAD, or with no branch, is not asked about.
  fakeGh(answer({ b0: [pr(7)] }))
  expect(await sent([thread("b"), thread("c", "HEAD")])).toEqual([[thread("b"), thread("c", "HEAD")]])
  expect(runs()).toBe(1)
})

test("asks again once what it knows is ten minutes old, and sends again only for a pull request it did not know", async () => {
  setSystemTime(new Date(1_000_000))
  fakeGh(answer({ b0: [pr(7)], b1: [] }))
  await sent([thread("a", "feat"), thread("b", "spike")])
  setSystemTime(new Date(1_000_000 + FRESH_MS + 1))
  // The same pull request as before is nothing new.
  expect(await sent([thread("a", "feat")])).toHaveLength(1)
  expect(runs()).toBe(2)
  // A branch that had none now has one.
  setSystemTime(new Date(1_000_000 + 2 * FRESH_MS + 2))
  fakeGh(answer({ b0: [pr(7)], b1: [pr(8)] }))
  const replies = await sent([thread("a", "feat"), thread("b", "spike")])
  expect(replies[1]!.map((t) => t.pr?.number)).toEqual([7, 8])
})

test("finds a pull request in a repo whose default branch GitHub does not name, such as an empty one", async () => {
  fakeGh(answer({ b0: [pr(7)] }, null))
  expect((await sent([thread("a", "feat")]))[1]![0]!.pr?.number).toBe(7)
})

test("shows no pull request when gh answers with an error, and waits before it asks again", async () => {
  fakeGh(answer({ b0: [pr(7)] }), 1)
  expect(await sent([thread("a", "feat")])).toEqual([[thread("a", "feat")]])
  await sent([thread("a", "feat")])
  expect(runs()).toBe(1)
})
