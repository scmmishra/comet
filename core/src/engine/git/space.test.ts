import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmodSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import type { Space } from "@comet/protocol"
import { currentBranch, forgetSpacePullRequests, readSpace, sendSpace } from "./space"
import { gitRepo, tempFolder, until } from "../../test-support"

const path = process.env.PATH
// No test runs the real gh, which could ask GitHub.
beforeEach(() => {
  forgetSpacePullRequests()
  fakeGh()
})
afterEach(() => {
  process.env.PATH = path
})

/** Puts a `gh` first on the PATH that prints `answer` for `gh pr view`, or fails, as it does for a branch with no pull request. */
function fakeGh(answer?: object) {
  const bin = tempFolder("gh")
  writeFileSync(join(bin, "answer.json"), JSON.stringify(answer ?? {}))
  const reply = answer ? `cat "${join(bin, "answer.json")}"` : "exit 1"
  writeFileSync(join(bin, "gh"), `#!/bin/sh\n${reply}\n`)
  chmodSync(join(bin, "gh"), 0o755)
  process.env.PATH = `${bin}:${path}`
}

test("reads the branch and uncommitted changes of a repo, a new file's lines included", async () => {
  const repo = gitRepo({ "a.txt": "one\ntwo\n" })
  repo.write("a.txt", "one\nthree\nfour\n")
  repo.write("new.txt", "new\n")
  const space = await readSpace(repo.dir)
  expect(space?.branch).toBe("main")
  expect(space?.changes).toEqual({ files: 2, additions: 3, deletions: 1 })
})

test("counts staged files before the first commit", async () => {
  const dir = tempFolder("fresh")
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir })
  git("init", "-q", "-b", "main")
  await Bun.write(join(dir, "a.txt"), "one\n")
  await Bun.write(join(dir, "b.txt"), "one\ntwo\n")
  git("add", ".")
  const space = await readSpace(dir)
  expect(space?.changes).toEqual({ files: 2, additions: 3, deletions: 0 })
})

test("a project in a subfolder counts only its own folder, as Review does", async () => {
  const repo = gitRepo({ "app/a.ts": "one\n", "web/b.ts": "one\n" })
  repo.write("app/a.ts", "two\n")
  repo.write("web/b.ts", "two\n")
  repo.write("web/new.ts", "new\n")
  expect((await readSpace(join(repo.dir, "app")))?.changes).toEqual({ files: 1, additions: 1, deletions: 1 })
})

test("counts a binary file without lines", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  repo.write("image.png", "\u0000\u0001binary")
  expect((await readSpace(repo.dir))?.changes).toEqual({ files: 1, additions: 0, deletions: 0 })
})

test("has no count of changes when Git cannot say", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  await Bun.write(join(repo.dir, ".git", "index"), "not an index")
  const space = await readSpace(repo.dir)
  expect(space?.branch).toBe("main")
  expect(space?.changes).toBeUndefined()
})

test("is null outside a repo", async () => {
  expect(await readSpace(tempFolder("plain"))).toBeNull()
})

test("names the main checkout's matching folder for a folder in a worktree", async () => {
  const repo = gitRepo({ "app/a.ts": "one\n" })
  const worktree = join(tempFolder("worktree"), "side")
  repo.git("worktree", "add", "-q", "-b", "side", worktree)
  expect((await readSpace(join(repo.dir, "app")))?.worktree).toBeUndefined()
  const space = await readSpace(join(worktree, "app"))
  expect(space?.branch).toBe("side")
  expect(space?.worktree?.main.endsWith(join(basename(repo.dir), "app"))).toBe(true)
})

test("names a detached HEAD by its commit, and has no branch for it", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const sha = repo.git("rev-parse", "--short", "HEAD")
  expect(await currentBranch(repo.dir)).toBe("main")
  repo.git("checkout", "-q", "--detach")
  expect((await readSpace(repo.dir))?.branch).toBe(`detached at ${sha}`)
  expect(await currentBranch(repo.dir)).toBeUndefined()
  expect(await currentBranch(tempFolder("plain"))).toBeUndefined()
})

test("counts the commits ahead of and behind the upstream branch, and none without one", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  expect((await readSpace(repo.dir))?.upstream).toBeUndefined()
  repo.git("checkout", "-q", "-b", "feat", "--track", "main")
  repo.git("commit", "-q", "--allow-empty", "-m", "one")
  repo.git("commit", "-q", "--allow-empty", "-m", "two")
  repo.git("checkout", "-q", "main")
  repo.git("commit", "-q", "--allow-empty", "-m", "three")
  repo.git("checkout", "-q", "feat")
  expect((await readSpace(repo.dir))?.upstream).toEqual({ ahead: 2, behind: 1 })
})

test("reads the branch's pull request and sorts its checks into passed, failed and pending", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const outcomes = [
    { conclusion: "SUCCESS" },
    { conclusion: "NEUTRAL" },
    { conclusion: "SKIPPED" },
    // A commit status reports a state, in lower case.
    { state: "success" },
    { conclusion: "FAILURE" },
    { state: "ERROR" },
    { conclusion: "TIMED_OUT" },
    { conclusion: "CANCELLED" },
    { conclusion: "ACTION_REQUIRED" },
    { status: "IN_PROGRESS" },
    { state: "PENDING" },
  ]
  fakeGh({ number: 7, title: "Search", url: "https://github.com/me/web/pull/7", state: "OPEN", isDraft: true, statusCheckRollup: outcomes })
  expect((await readSpace(repo.dir))?.pr).toEqual({ number: 7, title: "Search", url: "https://github.com/me/web/pull/7", state: "OPEN", draft: true, checks: { passed: 4, failed: 5, pending: 2 } })
  fakeGh({ number: 8, title: "Docs", url: "https://github.com/me/web/pull/8", state: "MERGED", isDraft: false })
  expect((await readSpace(repo.dir))?.pr?.checks).toEqual({ passed: 0, failed: 0, pending: 0 })
})

test("has no pull request when gh finds none", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const space = await readSpace(repo.dir)
  expect(space?.branch).toBe("main")
  expect(space?.pr).toBeUndefined()
})

test("sendSpace replies immediately without waiting on gh, enriches asynchronously, and caches the PR", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const bin = tempFolder("gh-slow")
  const callsFile = join(bin, "calls")
  writeFileSync(callsFile, "")
  writeFileSync(
    join(bin, "answer.json"),
    JSON.stringify({ number: 12, title: "Fast Space", url: "https://github.com/me/web/pull/12", state: "OPEN", isDraft: false }),
  )
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho 1 >> "${callsFile}"\nsleep 0.15\ncat "${join(bin, "answer.json")}"\n`)
  chmodSync(join(bin, "gh"), 0o755)
  process.env.PATH = `${bin}:${path}`

  const replies: (Space | null)[] = []
  let done = false
  const pending = sendSpace(repo.dir, (space) => void replies.push(space)).then(() => {
    done = true
  })

  await until(() => replies.length === 1)
  expect(done).toBe(false)
  expect(replies[0]).toMatchObject({ branch: "main" })
  expect(replies[0]!.pr).toBeUndefined()

  await pending
  expect(replies).toHaveLength(2)
  expect(replies[1]!.pr).toEqual({ number: 12, title: "Fast Space", url: "https://github.com/me/web/pull/12", state: "OPEN", draft: false, checks: { passed: 0, failed: 0, pending: 0 } })

  // A subsequent read reuses the cached PR immediately and does not spawn gh again.
  const cachedReplies: (Space | null)[] = []
  await sendSpace(repo.dir, (space) => void cachedReplies.push(space))
  expect(cachedReplies).toHaveLength(1)
  expect(cachedReplies[0]!.pr?.number).toBe(12)
  expect(readFileSync(callsFile, "utf8").trim().split("\n")).toHaveLength(1)
})

test("sendSpace does not let a slow PR lookup overwrite newer local Space counts", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const bin = tempFolder("gh-slow-race")
  writeFileSync(
    join(bin, "answer.json"),
    JSON.stringify({ number: 99, title: "Late PR", url: "https://github.com/me/web/pull/99", state: "OPEN", isDraft: false }),
  )
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nsleep 0.2\ncat "${join(bin, "answer.json")}"\n`)
  chmodSync(join(bin, "gh"), 0o755)
  process.env.PATH = `${bin}:${path}`

  const replies: (Space | null)[] = []
  const broadcast = (space: Space | null) => void replies.push(space)

  const first = sendSpace(repo.dir, broadcast)
  await until(() => replies.length === 1)
  expect(replies[0]!.changes).toEqual({ files: 0, additions: 0, deletions: 0 })

  // Edit files while the first call's gh lookup is still in flight, then trigger a second refresh.
  repo.write("a.txt", "one\ntwo\nthree\n")
  repo.write("b.txt", "added\n")
  const second = sendSpace(repo.dir, broadcast)
  await Promise.all([first, second])

  // Final reply must carry the PR AND the newer 2-file counts, never reverting to 0 files.
  const last = replies.at(-1)!
  expect(last.pr?.number).toBe(99)
  expect(last.changes).toEqual({ files: 2, additions: 3, deletions: 0 })
  // After the 2-file local update landed, no later reply reverted to 0 files.
  const updatedIndex = replies.findIndex((space) => space?.changes?.files === 2)
  expect(updatedIndex).toBeGreaterThanOrEqual(1)
  for (const after of replies.slice(updatedIndex)) {
    expect(after?.changes?.files).toBe(2)
  }
})
