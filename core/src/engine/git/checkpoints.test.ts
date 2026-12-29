import { afterEach, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { branchBase, capture, captureRestoreBackup, captureWithin, changesSince, checkpointChanges, checkpointSummary, headTree, listRestoreBackups, releaseCheckpoints, restoreCheckpoint, restoreFromBackup, snapshot, uncommittedCounts, uncommittedWork } from "./checkpoints"
import { gitRepo, tempFolder, until } from "../../test-support"

const path = process.env.PATH
afterEach(() => {
  process.env.PATH = path
})

/** A Git whose `add` calls each wait until the test lets them go or stops them. */
function heldGit() {
  const bin = tempFolder("held-git"), calls = join(bin, "calls"), open = join(bin, "open"), broken = join(bin, "broken")
  const real = join(Bun.spawnSync(["git", "--exec-path"]).stdout.toString().trim(), "git")
  writeFileSync(calls, "")
  writeFileSync(join(bin, "git"), `#!/bin/sh
[ "$1" = --exec-path ] && { echo "${bin}"; exit; }
case " $* " in *" add -A "*)
  echo add >> "${calls}"
  until [ -e "${open}" ]; do [ -e "${broken}" ] && kill -9 $$; sleep 0.01; done;;
esac
exec "${real}" "$@"
`, { mode: 0o755 })
  process.env.PATH = `${bin}:${path}`
  return { adds: () => readFileSync(calls, "utf8").split("\n").length - 1, letGo: () => writeFileSync(open, ""), stop: () => writeFileSync(broken, "") }
}

test("reports what changed since a snapshot, new and deleted files included", async () => {
  const repo = gitRepo({ "a.txt": "one\ntwo\n", "old.txt": "gone\n" })
  const base = (await snapshot(repo.dir))?.tree
  repo.write("a.txt", "one\nthree\n")
  repo.write("new.txt", "hello\n")
  rmSync(join(repo.dir, "old.txt"))

  const changes = await changesSince(repo.dir, async () => base)
  expect(changes.map(({ path, status, additions, deletions }) => ({ path, status, additions, deletions }))).toEqual([
    { path: "a.txt", status: "modified", additions: 1, deletions: 1 },
    { path: "new.txt", status: "added", additions: 1, deletions: 0 },
    { path: "old.txt", status: "deleted", additions: 0, deletions: 1 },
  ])
  expect(changes[0]!.patch).toContain("+three")
})

test("reports a renamed file under its new path, and the next file its own counts", async () => {
  const repo = gitRepo({ "src/old-name.ts": "export const a = 1\n".repeat(20), "z.txt": "one\n" })
  repo.git("config", "diff.renames", "false")
  const base = (await snapshot(repo.dir))?.tree
  repo.git("mv", "src/old-name.ts", "src/new-name.ts")
  repo.write("z.txt", "one\ntwo\nthree\n")
  const [change, z] = await changesSince(repo.dir, async () => base)
  expect(change).toMatchObject({ path: "src/new-name.ts", status: "renamed" })
  expect(z).toMatchObject({ path: "z.txt", status: "modified", additions: 2, deletions: 0 })
})

test("leaves the user's index alone", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  repo.write("staged.txt", "staged\n")
  repo.git("add", "staged.txt")
  const indexBefore = readFileSync(join(repo.dir, ".git", "index"))
  await snapshot(repo.dir)
  expect(readFileSync(join(repo.dir, ".git", "index")).equals(indexBefore)).toBe(true)
  expect(repo.git("diff", "--cached", "--name-only")).toBe("staged.txt")
})

test("has no changes when nothing moved", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const base = (await snapshot(repo.dir))?.tree
  expect(await changesSince(repo.dir, async () => base)).toEqual([])
})

test("compares uncommitted work with the last commit, and a branch's work with where it left main", async () => {
  const { dir, git, write } = gitRepo({ "a.ts": "one\n" })
  git("checkout", "-q", "-b", "feature")
  write("b.ts", "committed on the branch\n")
  git("add", ".")
  git("commit", "-q", "-m", "branch work")
  write("a.ts", "one\ntwo\n")

  const uncommitted = await changesSince(dir, headTree)
  expect(uncommitted.map((file) => file.path)).toEqual(["a.ts"])
  const branch = await changesSince(dir, branchBase)
  expect(branch.map((file) => file.path).sort()).toEqual(["a.ts", "b.ts"])
})

test("compares a branch with the remote's default branch, whatever its name", async () => {
  const upstream = gitRepo({ "a.ts": "one\n" })
  upstream.git("branch", "-m", "main", "trunk")
  const dir = join(tempFolder("clone"), "clone")
  Bun.spawnSync(["git", "clone", "-q", upstream.dir, dir])
  const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=Comet", "-c", "user.email=comet@example.com", ...args], { cwd: dir })
  git("checkout", "-q", "-b", "feature")
  writeFileSync(join(dir, "b.ts"), "committed on the branch\n")
  git("add", ".")
  git("commit", "-q", "-m", "branch work")
  expect(paths(await changesSince(dir, branchBase))).toEqual(["b.ts"])
})

test("with no default branch to compare with, a branch's work is its uncommitted work", async () => {
  const { dir, git, write } = gitRepo({ "a.ts": "one\n" })
  git("branch", "-m", "main", "trunk")
  write("b.ts", "committed\n")
  git("add", ".")
  git("commit", "-q", "-m", "more")
  write("a.ts", "two\n")
  expect(paths(await changesSince(dir, branchBase))).toEqual(["a.ts"])
})

test("has no base outside a Git repo", async () => {
  expect(await headTree(tempFolder("plain"))).toBeUndefined()
})

test("a repo with no commits compares its files with none", async () => {
  const dir = tempFolder("fresh")
  Bun.spawnSync(["git", "init", "-q", dir])
  writeFileSync(join(dir, "a.txt"), "one\n")
  expect((await changesSince(dir, headTree)).map(({ path, status }) => ({ path, status }))).toEqual([{ path: "a.txt", status: "added" }])
  expect(await uncommittedCounts(dir)).toEqual({ files: 1, additions: 1, deletions: 0 })
})

test("a bare repo and a repo's .git folder have no working tree, so no changes", async () => {
  const bare = tempFolder("bare")
  Bun.spawnSync(["git", "init", "-q", "--bare", bare])
  for (const dir of [bare, join(gitRepo({ "a.txt": "one\n" }).dir, ".git")]) {
    expect(await snapshot(dir)).toBeUndefined()
    expect(await changesSince(dir, headTree)).toEqual([])
    expect(await uncommittedCounts(dir)).toBeUndefined()
  }
})

function commitEarlier(dir: string, message: string) {
  const env = { ...process.env, GIT_COMMITTER_DATE: `@${Math.floor(Date.now() / 1000) - 3600}` }
  Bun.spawnSync(["git", "add", "-A"], { cwd: dir })
  Bun.spawnSync(["git", "commit", "-q", "-m", message], { cwd: dir, env })
}

const paths = (files: readonly { path: string }[]) => files.map((file) => file.path).sort()

test("leaves out the files a switch to a branch built on this one brings in", async () => {
  const { dir, git, write } = gitRepo({ "a.ts": "one\n" })
  git("checkout", "-q", "-b", "next")
  write("b.ts", "the next pull request\n")
  commitEarlier(dir, "next")
  git("checkout", "-q", "main")
  const from = (await capture(dir))!
  git("checkout", "-q", "next")
  expect(await checkpointChanges(dir, from, (await capture(dir))!)).toEqual([])
})

test("leaves out what a switch brings in, and keeps what the turn wrote, committed or not", async () => {
  const { dir, git, write } = gitRepo({ "a.ts": "one\n" })
  git("checkout", "-q", "-b", "other")
  write("theirs.ts", "someone else's\n")
  commitEarlier(dir, "theirs")
  git("checkout", "-q", "main")
  const from = (await capture(dir))!
  write("dirty.ts", "uncommitted\n")
  git("checkout", "-q", "other")
  write("mine.ts", "committed in the turn\n")
  git("add", "mine.ts")
  git("commit", "-q", "-m", "mine")
  expect(paths(await checkpointChanges(dir, from, (await capture(dir))!))).toEqual(["dirty.ts", "mine.ts"])
})

test("leaves out a branch's earlier work when the turn switches off it to a new branch", async () => {
  const { dir, git, write } = gitRepo({ "a.ts": "one\n" })
  git("checkout", "-q", "-b", "export")
  write("export.ts", "the export branch's own work\n")
  commitEarlier(dir, "export work")
  git("checkout", "-q", "main")
  write("pulled.ts", "a commit the pull brings in\n")
  commitEarlier(dir, "pulled")
  git("checkout", "-q", "export")
  const from = (await capture(dir))!
  git("checkout", "-q", "main")
  git("checkout", "-q", "-b", "new")
  expect(await checkpointChanges(dir, from, (await capture(dir))!)).toEqual([])
})

test("leaves out a branch merged in cleanly during the turn", async () => {
  const { dir, git, write } = gitRepo({ "a.ts": "one\n" })
  git("checkout", "-q", "-b", "feature")
  write("feature.ts", "from the feature branch\n")
  commitEarlier(dir, "feature")
  git("checkout", "-q", "main")
  write("main.ts", "on main\n")
  commitEarlier(dir, "main work")
  const from = (await capture(dir))!
  git("merge", "-q", "--no-ff", "-m", "merge feature", "feature")
  expect(await checkpointChanges(dir, from, (await capture(dir))!)).toEqual([])
})

test("sees a same-size edit made in the second the user's index was written", async () => {
  for (let round = 0; round < 5; round++) {
    const { dir, write } = gitRepo({ "a.ts": "one\n" })
    const base = (await snapshot(dir))?.tree
    write("a.ts", "two\n")
    expect(paths(await changesSince(dir, async () => base))).toEqual(["a.ts"])
  }
})

test("keeps every file while HEAD stays put", async () => {
  const { dir, write } = gitRepo({ "a.ts": "one\n" })
  const from = (await capture(dir))!
  write("a.ts", "changed\n")
  expect(paths(await checkpointChanges(dir, from, (await capture(dir))!))).toEqual(["a.ts"])
})

test("chains turns: the next turn starts where the last one ended, and counts edits made between them", async () => {
  const { dir, write } = gitRepo({ "a.ts": "one\n" })
  const start = (await capture(dir))!
  write("a.ts", "turn one\n")
  const first = (await capture(dir))!
  write("between.ts", "the user's edit between turns\n")
  write("b.ts", "turn two\n")
  const second = (await capture(dir))!
  expect(paths(await checkpointChanges(dir, start, first))).toEqual(["a.ts"])
  expect(paths(await checkpointChanges(dir, first, second))).toEqual(["b.ts", "between.ts"])
  expect(paths(await checkpointChanges(dir, start, second))).toEqual(["a.ts", "b.ts", "between.ts"])
})

test("keeps checkpoints from git gc under this Comet's refs, and lets go of those no thread names", async () => {
  const { dir, git, write } = gitRepo({ "a.ts": "one\n" })
  const kept = (await capture(dir))!
  write("a.ts", "changed\n")
  const dropped = (await capture(dir))!
  git("update-ref", `refs/comet/dev/checkpoints/${dropped}`, dropped)
  expect(git("for-each-ref", "--format=%(refname)", "refs/comet/main/checkpoints/").split("\n").sort()).toEqual([`refs/comet/main/checkpoints/${dropped}`, `refs/comet/main/checkpoints/${kept}`].sort())

  await releaseCheckpoints([{ project: dir, commits: [kept] }])
  expect(git("for-each-ref", "--format=%(refname)", "refs/comet/")).toBe([`refs/comet/dev/checkpoints/${dropped}`, `refs/comet/main/checkpoints/${kept}`].join("\n"))
  expect(git("branch", "--format=%(refname:short)")).toBe("main")
  expect(git("log", "--format=%s")).toBe("init")
})

test("reads paths Git would quote or split", async () => {
  const repo = gitRepo({ "x b/café.ts": "one\n" })
  const base = (await snapshot(repo.dir))?.tree
  repo.write("x b/café.ts", "changed\n")
  const [change] = await changesSince(repo.dir, async () => base)
  expect(change).toMatchObject({ path: "x b/café.ts", additions: 1, deletions: 1 })
  expect(change!.patch).toContain("+changed")
})

test("reads the same patch whatever the user's diff settings", async () => {
  const repo = gitRepo({ "a.ts": "one\n\nthree\n" })
  for (const [key, value] of [["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"], ["diff.suppressBlankEmpty", "true"], ["diff.relative", "true"], ["color.diff", "always"]]) repo.git("config", key!, value!)
  const base = (await snapshot(repo.dir))?.tree
  repo.write("a.ts", "one\n\n3\n")
  const [change] = await changesSince(repo.dir, async () => base)
  expect(change).toMatchObject({ path: "a.ts", additions: 1, deletions: 1 })
  expect(change!.patch).toContain("\n one\n \n-three\n+3")
})

test("lists a changed submodule even when the user asks diffs for its log", async () => {
  const inner = gitRepo({ "lib.ts": "one\n" })
  const repo = gitRepo({ "a.ts": "one\n" })
  repo.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", inner.dir, "vendor")
  repo.git("commit", "-q", "-m", "add submodule")
  repo.git("config", "diff.submodule", "log")
  const base = (await snapshot(repo.dir))?.tree
  inner.write("lib.ts", "two\n")
  inner.git("commit", "-qam", "two")
  Bun.spawnSync(["git", "pull", "-q"], { cwd: join(repo.dir, "vendor") })
  expect(paths(await changesSince(repo.dir, async () => base))).toEqual(["vendor"])
})

test("a project in a subfolder of a repo shows only its own files", async () => {
  const { dir, write } = gitRepo({ "app/a.ts": "one\n", "other/b.ts": "one\n" })
  const project = join(dir, "app")
  const from = (await capture(project))!
  write("app/a.ts", "changed\n")
  write("app/new.ts", "new\n")
  write("other/b.ts", "changed\n")
  write("other/new.ts", "new\n")
  expect(paths(await checkpointChanges(project, from, (await capture(project))!))).toEqual(["app/a.ts", "app/new.ts"])
  expect(paths(await changesSince(project, headTree))).toEqual(["app/a.ts", "app/new.ts"])
})

test("names a path that holds a tab, and gives quoted paths their patch and status", async () => {
  const repo = gitRepo({ 'q"uote.txt': "one\n", "back\\slash.txt": "gone\n" })
  const base = (await snapshot(repo.dir))?.tree
  repo.write("a\tb.txt", "tab\n")
  repo.write('q"uote.txt', "two\n")
  rmSync(join(repo.dir, "back\\slash.txt"))
  const changes = await changesSince(repo.dir, async () => base)
  expect(changes.map(({ path, status }) => ({ path, status }))).toEqual([
    { path: "a\tb.txt", status: "added" },
    { path: "back\\slash.txt", status: "deleted" },
    { path: 'q"uote.txt', status: "modified" },
  ])
  expect(changes[0]!.patch).toContain("+tab")
  expect(changes[1]!.patch).toContain("-gone")
  expect(changes[2]!.patch).toContain("+two")
})

test("gives a file that changed type both halves of its patch, and the next file its own", async () => {
  const repo = gitRepo({ "z.txt": "one\n" })
  symlinkSync("target", join(repo.dir, "link"))
  repo.git("add", "link")
  repo.git("commit", "-qm", "link")
  const base = (await snapshot(repo.dir))?.tree
  rmSync(join(repo.dir, "link"))
  repo.write("link", "now a file\n")
  repo.write("z.txt", "two\n")
  const [link, z] = await changesSince(repo.dir, async () => base)
  expect(link).toMatchObject({ path: "link", status: "modified" })
  expect(link!.patch).toContain("+now a file")
  expect(z).toMatchObject({ path: "z.txt", status: "modified" })
  expect(z!.patch).toContain("+two")
})

test("keeps a patch whole when the file holds a lone carriage return before a patch header's words", async () => {
  const repo = gitRepo({ "a.txt": "one\n", "b.txt": "one\n" })
  const base = (await snapshot(repo.dir))?.tree
  repo.write("a.txt", "two\rdiff --git a/x b/x\u2028diff --git a/y b/y\n")
  repo.write("b.txt", "b two\n")
  const [a, b] = await changesSince(repo.dir, async () => base)
  expect(a!.patch).toContain("+two\rdiff --git a/x b/x\u2028diff --git a/y b/y\n")
  expect(b!.patch).toContain("+b two")
  expect(b!.patch).not.toContain("a/x")
})

test("a file past the patch's byte limit keeps its status, with no patch", async () => {
  const repo = gitRepo({ "keep.txt": "one\n" })
  const base = (await snapshot(repo.dir))?.tree
  repo.write("a-large.txt", ("y".repeat(99) + "\n").repeat(110_000))
  repo.write("z-new.txt", "new\n")
  const changes = await changesSince(repo.dir, async () => base)
  const added = changes.find((change) => change.path === "z-new.txt")
  expect(added).toMatchObject({ status: "added", additions: 1, patch: "" })
})

test("keeps the checkpoints of every project in a repo, whether a folder or a worktree", async () => {
  const { dir, git, write } = gitRepo({ "app/a.ts": "one\n", "web/b.ts": "one\n" })
  const worktree = join(tempFolder("worktree"), "tree")
  git("worktree", "add", "-q", "-b", "side", worktree)
  write("app/a.ts", "two\n")
  write("web/b.ts", "three\n")
  writeFileSync(join(worktree, "side.ts"), "side\n")
  const [app, web, side] = [(await capture(join(dir, "app")))!, (await capture(join(dir, "web")))!, (await capture(worktree))!]
  write("root.ts", "root\n")
  const gone = (await capture(dir))!
  await releaseCheckpoints([
    { project: join(dir, "app"), commits: [app] },
    { project: join(dir, "web"), commits: [web] },
    { project: worktree, commits: [side] },
    { project: tempFolder("not-a-repo"), commits: [] },
  ])
  const refs = git("for-each-ref", "--format=%(refname:lstrip=-1)", "refs/comet/").split("\n")
  expect(refs.sort()).toEqual([app, web, side].sort())
  expect(refs).not.toContain(gone)
})

test("sees edits to files the user marked assume-unchanged or skip-worktree, and keeps a sparse checkout's absent files", async () => {
  const repo = gitRepo({ "assumed.txt": "one\n", "skipped.txt": "one\n", "sparse.txt": "one\n" })
  repo.git("update-index", "--assume-unchanged", "assumed.txt")
  repo.git("update-index", "--skip-worktree", "skipped.txt", "sparse.txt")
  const base = (await snapshot(repo.dir))?.tree
  repo.write("assumed.txt", "two\n")
  repo.write("skipped.txt", "two\n")
  rmSync(join(repo.dir, "sparse.txt"))
  expect(paths(await changesSince(repo.dir, async () => base))).toEqual(["assumed.txt", "skipped.txt"])
  expect(repo.git("ls-files", "-v")).toBe("h assumed.txt\nS skipped.txt\nS sparse.txt")
})

test("keeps a file the turn committed by amending the last commit", async () => {
  const { dir, git, write } = gitRepo({ "a.ts": "one\n", "b.ts": "one\n" })
  const from = (await capture(dir))!
  write("a.ts", "two\n")
  git("commit", "-q", "--amend", "-am", "init, amended")
  expect(paths(await checkpointChanges(dir, from, (await capture(dir))!))).toEqual(["a.ts"])
})

test("a turn that changed nothing has no changes, even when both checkpoints are one commit", async () => {
  const { dir } = gitRepo({ "a.ts": "one\n" })
  const commit = (await capture(dir))!
  expect(await checkpointChanges(dir, commit, commit)).toEqual([])
})

test("keeps every file of a turn that made a repo's first commit", async () => {
  const dir = tempFolder("fresh")
  Bun.spawnSync(["git", "init", "-q", dir])
  const from = (await capture(dir))!
  writeFileSync(join(dir, "a.txt"), "committed\n")
  Bun.spawnSync(["git", "add", "a.txt"], { cwd: dir })
  Bun.spawnSync(["git", "-c", "user.name=Comet", "-c", "user.email=comet@example.com", "commit", "-q", "-m", "first"], { cwd: dir })
  writeFileSync(join(dir, "b.txt"), "uncommitted\n")
  expect(paths(await checkpointChanges(dir, from, (await capture(dir))!))).toEqual(["a.txt", "b.txt"])
})

test("keeps a file a long turn committed, from any moment after the turn started", async () => {
  const { dir, git, write } = gitRepo({ "a.ts": "one\n" })
  const started = Math.floor(Date.now() / 1000) - 3600
  process.env.GIT_COMMITTER_DATE = `@${started}`
  let from: string
  try {
    from = (await capture(dir))!
  } finally {
    delete process.env.GIT_COMMITTER_DATE
  }
  write("a.ts", "two\n")
  git("add", "a.ts")
  Bun.spawnSync(["git", "commit", "-q", "-m", "turn"], { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: `@${started + 1800}` } })
  expect(paths(await checkpointChanges(dir, from, (await capture(dir))!))).toEqual(["a.ts"])
})

test("keeps a new file the turn removed when a switch brings it back under another name", async () => {
  const text = "export const shared = 1\n".repeat(20)
  const { dir, git, write } = gitRepo({ "z.ts": "one\n" })
  git("checkout", "-q", "-b", "other")
  write("theirs.ts", text)
  commitEarlier(dir, "theirs")
  git("checkout", "-q", "main")
  write("mine.ts", text)
  const from = (await capture(dir))!
  rmSync(join(dir, "mine.ts"))
  git("checkout", "-q", "other")
  write("z.ts", "one\ntwo\n")
  const changes = await checkpointChanges(dir, from, (await capture(dir))!)
  expect(changes.map(({ path, status, additions }) => ({ path, status, additions }))).toEqual([
    { path: "theirs.ts", status: "renamed", additions: 0 },
    { path: "z.ts", status: "modified", additions: 1 },
  ])
})

test("a capture within its bound gives its commit, and one that outlasts it is waited for only once in its folder", async () => {
  const repo = gitRepo({ "a.txt": "one\n" }), other = gitRepo({ "a.txt": "one\n" }), git = heldGit()
  expect(await captureWithin(repo.dir, 0)).toBeUndefined()
  await until(() => git.adds() === 1)
  for (let i = 0; i < 3; i++) expect(await captureWithin(repo.dir, 60_000)).toBeUndefined()
  expect(git.adds()).toBe(1)

  const elsewhere = captureWithin(other.dir, 60_000)
  await until(() => git.adds() === 2)
  git.letGo()
  expect(await elsewhere).toMatch(/^[0-9a-f]{40}$/)
})

test("once a late capture finishes, the next one is waited for again and holds the files as they are then", async () => {
  const repo = gitRepo({ "a.txt": "one\n" }), git = heldGit()
  await captureWithin(repo.dir, 0)
  await until(() => git.adds() === 1)
  git.letGo()
  await until(() => repo.git("for-each-ref", "refs/comet") !== "")
  repo.write("a.txt", "two\n")
  const commit = await captureWithin(repo.dir, 60_000)
  expect(repo.git("show", `${commit}:a.txt`)).toBe("two")
})

test("after a late capture fails, none is waited for until a snapshot of the folder finishes", async () => {
  const repo = gitRepo({ "a.txt": "one\n" }), git = heldGit()
  // One that ran before the wait ran out says nothing about the folder since.
  const before = snapshot(repo.dir).catch(() => undefined)
  await until(() => git.adds() === 1)
  await captureWithin(repo.dir, 0)
  await until(() => git.adds() === 2)
  git.stop()
  await before
  await expect(capture(repo.dir)).rejects.toThrow("stopped by SIGKILL")
  expect(git.adds()).toBe(3)
  expect(await captureWithin(repo.dir, 60_000)).toBeUndefined()
  expect(git.adds()).toBe(3)

  git.letGo()
  await snapshot(repo.dir)
  expect(await captureWithin(repo.dir, 60_000)).toMatch(/^[0-9a-f]{40}$/)
})

test("a capture outside a repo gives none, and one that Git fails in a repo says why", async () => {
  expect(await capture(tempFolder("plain"))).toBeUndefined()
  const repo = gitRepo({ "a.txt": "one\n" })
  writeFileSync(join(repo.dir, "b.txt"), "new\n")
  const objects = join(repo.dir, ".git", "objects")
  chmodSync(objects, 0o555)
  try {
    await expect(capture(repo.dir)).rejects.toThrow()
    expect(await captureWithin(repo.dir, 60_000)).toBeUndefined()
  } finally {
    chmodSync(objects, 0o755)
  }
})

test("a capture in a repo with no commits has no parent, and one from a subfolder finds the repo's index", async () => {
  const dir = tempFolder("fresh")
  Bun.spawnSync(["git", "init", "-q", dir])
  writeFileSync(join(dir, "a.txt"), "one\n")
  const commit = (await capture(dir))!
  const show = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir }).stdout.toString().trim()
  expect(show("log", "--format=%P", "-1", commit)).toBe("")
  expect(show("ls-tree", "--name-only", commit)).toBe("a.txt")

  const repo = gitRepo({ "app/a.ts": "one\n", "other.ts": "one\n" })
  repo.write("app/new.ts", "new\n")
  const inApp = (await capture(join(repo.dir, "app")))!
  expect(repo.git("log", "--format=%P", "-1", inApp)).toBe(repo.git("rev-parse", "HEAD"))
  expect(repo.git("ls-tree", "-r", "--name-only", inApp)).toBe("app/a.ts\napp/new.ts\nother.ts")
})

const emptyRepo = (dir: string) => Bun.spawnSync(["git", "init", "-q", dir])

test("records a CRLF file that core.safecrlf refuses", async () => {
  const { dir, git, write } = gitRepo({ "a.txt": "one\n" })
  git("config", "core.safecrlf", "true")
  git("config", "core.autocrlf", "input")
  const from = (await capture(dir))!
  write("windows.txt", "one\r\n")
  expect(paths(await checkpointChanges(dir, from, (await capture(dir))!))).toEqual(["windows.txt"])
})

test("leaves out an unreadable file and a repo with no commits, and records every other file", async () => {
  const { dir, write } = gitRepo({ "app/a.txt": "one\n" })
  write("app/secret.txt", "secret\n")
  chmodSync(join(dir, "app", "secret.txt"), 0)
  emptyRepo(join(dir, "app", "nested"))
  for (const project of [dir, join(dir, "app")]) {
    const from = (await capture(project))!
    write("app/a.txt", `from ${project}\n`)
    write("app/new.txt", `from ${project}\n`)
    expect(paths(await checkpointChanges(project, from, (await capture(project))!))).toEqual(["app/a.txt", "app/new.txt"])
    expect(paths(await changesSince(project, headTree))).toEqual(["app/a.txt", "app/new.txt"])
  }
  expect(await uncommittedCounts(dir)).toEqual({ files: 2, additions: 2, deletions: 1 })
})

test("a file that could not be read in one of two checkpoints is in no list of what changed between them", async () => {
  const { dir, write, git } = gitRepo({ "tracked.txt": "one\n", "other.txt": "one\n" })
  git("switch", "-q", "-c", "feature")
  write("tracked.txt", "edited\n")
  write("né\nw.txt", "new\n")
  write("became-repo/a.txt", "new\n")
  const before = (await capture(dir))!
  for (const name of ["tracked.txt", "né\nw.txt"]) chmodSync(join(dir, name), 0)
  emptyRepo(join(dir, "became-repo"))
  rmSync(join(dir, "became-repo", "a.txt"))
  write("other.txt", "edited\n")
  write("copy.txt", "new\n")
  const during = (await capture(dir))!
  expect(paths(await checkpointChanges(dir, before, during))).toEqual(["copy.txt", "other.txt"])
  expect(paths(await changesSince(dir, async () => `${before}^{tree}`))).toEqual(["copy.txt", "other.txt"])
  git("add", "other.txt")
  git("commit", "-qm", "other")
  expect(paths(await checkpointChanges(dir, before, (await capture(dir))!))).toEqual(["copy.txt", "other.txt"])
  for (const name of ["tracked.txt", "né\nw.txt"]) chmodSync(join(dir, name), 0o644)
  write("other.txt", "again\n")
  expect(paths(await checkpointChanges(dir, during, (await capture(dir))!))).toEqual(["other.txt"])
  expect(readFileSync(join(dir, "né\nw.txt"), "utf8")).toBe("new\n")
})

test("a snapshot that Git fails in a repo says why, so it never reads as no changes", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  writeFileSync(join(repo.dir, ".git", "index"), "not an index")
  await expect(changesSince(repo.dir, headTree)).rejects.toThrow("index file")
  await expect(uncommittedCounts(repo.dir)).rejects.toThrow("index file")
  const plain = tempFolder("plain")
  expect(await changesSince(plain, headTree)).toEqual([])
  expect(await uncommittedCounts(plain)).toBeUndefined()
})

test("leaves out a folder that became unreadable, whose new files are not deleted and whose edits are not undone", async () => {
  for (const mode of [0o000, 0o444, 0o111]) {
    const repo = gitRepo({ "app/a.txt": "one\n", "app/in/kept.txt": "one\n", "app/in/edited.txt": "one\n" })
    const [project, folder] = [join(repo.dir, "app"), join(repo.dir, "app", "in")]
    repo.write("app/in/new.txt", "new\n")
    repo.write("app/in/edited.txt", "two\n")
    const from = (await capture(project))!
    repo.write("app/a.txt", "two\n")
    chmodSync(folder, mode)
    try {
      const to = (await capture(project))!
      expect([mode, (await checkpointChanges(project, from, to)).map((change) => change.path)]).toEqual([mode, ["app/a.txt"]])
      expect((await changesSince(project, headTree)).map((change) => change.path)).toEqual(["app/a.txt"])
      await expect(uncommittedWork(repo.dir)).rejects.toThrow("app/in")
    } finally {
      chmodSync(folder, 0o755)
    }
    const after = (await capture(project))!
    expect((await checkpointChanges(project, from, after)).map((change) => change.path)).toEqual(["app/a.txt"])
  }
})

test("lists a checkout's uncommitted files, the repos Git does not track in it, and whether it holds ignored files", async () => {
  const { dir, write } = gitRepo({ "a.ts": "one\n", ".gitignore": "*.log\nbuild/\n" })
  expect(await uncommittedWork(dir)).toEqual({ files: [], repos: [], ignored: false })
  write("a.ts", "two\n")
  write("new/b.ts", "new\n")
  write("debug.log", "ignored\n")
  write("build/out.js", "ignored\n")
  emptyRepo(join(dir, "nested"))
  write("nested/c.ts", "in the nested repo\n")
  expect(await uncommittedWork(dir)).toEqual({ files: ["a.ts", "new/b.ts"], repos: ["nested"], ignored: true })
  await expect(uncommittedWork(tempFolder("plain"))).rejects.toThrow("no working tree")
})

test("sees edits to a skip-worktree file in a worktree, and keeps its sparse checkout's absent files", async () => {
  const { git } = gitRepo({ "skipped.txt": "one\n", "sparse.txt": "one\n" })
  const worktree = join(tempFolder("worktree"), "tree")
  git("worktree", "add", "-q", "-b", "side", worktree)
  Bun.spawnSync(["git", "update-index", "--skip-worktree", "skipped.txt", "sparse.txt"], { cwd: worktree })
  writeFileSync(join(worktree, "skipped.txt"), "two\n")
  rmSync(join(worktree, "sparse.txt"))
  expect(paths(await changesSince(worktree, headTree))).toEqual(["skipped.txt"])
})

test("sees a same-size edit that keeps the time the user's index has for the file", async () => {
  const { dir, git, write } = gitRepo({ "a.ts": "one\n" })
  git("config", "core.trustctime", "false")
  const at = new Date((Math.floor(Date.now() / 1000) - 100) * 1000)
  utimesSync(join(dir, "a.ts"), at, at)
  git("update-index", "--refresh")
  utimesSync(join(dir, ".git", "index"), at, at)
  write("a.ts", "two\n")
  utimesSync(join(dir, "a.ts"), at, at)
  expect(paths(await changesSince(dir, headTree))).toEqual(["a.ts"])
})

test("a file Git cannot read, in a folder whose name holds a newline, leaves out no other folder", async () => {
  const { dir, write } = gitRepo({ "b/a.ts": "one\n" })
  for (const folder of ["x\nb", "x\nc"]) {
    write(`${folder}/secret.txt`, "secret\n")
    chmodSync(join(dir, folder, "secret.txt"), 0)
  }
  const from = (await capture(dir))!
  write("b/a.ts", "two\n")
  write("c/new.ts", "new\n")
  expect(paths(await checkpointChanges(dir, from, (await capture(dir))!))).toEqual(["b/a.ts", "c/new.ts"])
  expect(paths(await changesSince(dir, headTree))).toEqual(["b/a.ts", "c/new.ts"])
})

test("checkpointSummary matches checkpointChanges without patches, including when HEAD moves", async () => {
  const { dir, git, write } = gitRepo({ "a.ts": "one\n" })
  git("checkout", "-q", "-b", "other")
  write("theirs.ts", "theirs\n")
  commitEarlier(dir, "theirs")
  git("checkout", "-q", "main")
  const from = (await capture(dir))!
  write("dirty.ts", "uncommitted\n")
  git("checkout", "-q", "other")
  write("a.ts", "one\ntwo\n")
  git("add", "a.ts")
  git("commit", "-q", "-m", "edit a")
  const to = (await capture(dir))!

  const full = await checkpointChanges(dir, from, to)
  const stripped = full.map(({ patch: _patch, ...file }) => file)
  expect(await checkpointSummary(dir, from, to)).toEqual(stripped)
  expect(stripped.map((file) => file.path).sort()).toEqual(["a.ts", "dirty.ts"])
})

test("restoreCheckpoint restores tracked and pre-existing untracked files, removes turn additions, and leaves index clean", async () => {
  const { dir, git, write } = gitRepo({ "tracked.txt": "v0\n", "deleted.txt": "keep me\n", ".gitignore": "*.log\n" })
  write("preexisting.txt", "before\n")
  write("debug.log", "ignored\n")
  const checkpoint = (await capture(dir))!

  write("tracked.txt", "v1\n")
  rmSync(join(dir, "deleted.txt"))
  write("preexisting.txt", "after\n")
  write("created/new.txt", "created\n")
  write("staged-new.txt", "staged\n")
  git("add", "staged-new.txt")
  write("debug.log", "still ignored\n")

  await restoreCheckpoint(dir, checkpoint)

  expect(readFileSync(join(dir, "tracked.txt"), "utf8")).toBe("v0\n")
  expect(readFileSync(join(dir, "deleted.txt"), "utf8")).toBe("keep me\n")
  expect(readFileSync(join(dir, "preexisting.txt"), "utf8")).toBe("before\n")
  expect(readFileSync(join(dir, "debug.log"), "utf8")).toBe("still ignored\n")
  expect(existsSync(join(dir, "created"))).toBe(false)
  expect(existsSync(join(dir, "staged-new.txt"))).toBe(false)
  expect(git("diff", "--cached", "--name-only")).toBe("")
  expect(git("status", "--porcelain")).toBe("?? preexisting.txt")
})

test("restoreCheckpoint leaves unreadable paths and nested repos untouched, and handles unborn repos, case-only renames, and monorepo subfolders", async () => {
  const { dir, git, write } = gitRepo({ "app/a.txt": "one\n", "other/b.txt": "other-v0\n" })
  write("app/secret.txt", "secret\n")
  chmodSync(join(dir, "app", "secret.txt"), 0)
  emptyRepo(join(dir, "app", "nested"))
  write("app/nested/inner.txt", "nested\n")
  const project = join(dir, "app")
  const appCheckpoint = (await capture(project))!

  write("app/a.txt", "two\n")
  write("app/extra.txt", "extra\n")
  write("other/b.txt", "other-v1\n")
  try {
    await restoreCheckpoint(project, appCheckpoint)
    expect(readFileSync(join(dir, "app", "a.txt"), "utf8")).toBe("one\n")
    expect(existsSync(join(dir, "app", "extra.txt"))).toBe(false)
    expect(readFileSync(join(dir, "other", "b.txt"), "utf8")).toBe("other-v1\n")
    expect(readFileSync(join(dir, "app", "nested", "inner.txt"), "utf8")).toBe("nested\n")
    expect(existsSync(join(dir, "app", "secret.txt"))).toBe(true)
  } finally {
    chmodSync(join(dir, "app", "secret.txt"), 0o644)
  }

  write("app/CaseFile.txt", "case-v0\n")
  git("add", "app/CaseFile.txt")
  git("commit", "-q", "-m", "casefile")
  const caseCheckpoint = (await capture(dir))!
  git("mv", "app/CaseFile.txt", "app/casefile.txt")
  await restoreCheckpoint(dir, caseCheckpoint)
  expect(existsSync(join(dir, "app", "CaseFile.txt"))).toBe(true)
  expect(readFileSync(join(dir, "app", "CaseFile.txt"), "utf8")).toBe("case-v0\n")

  const unborn = tempFolder("unborn-restore")
  Bun.spawnSync(["git", "init", "-q", unborn])
  const emptyCheckpoint = (await capture(unborn))!
  writeFileSync(join(unborn, "late.txt"), "late\n")
  Bun.spawnSync(["git", "add", "late.txt"], { cwd: unborn })
  await restoreCheckpoint(unborn, emptyCheckpoint)
  expect(existsSync(join(unborn, "late.txt"))).toBe(false)
  expect(Bun.spawnSync(["git", "ls-files", "--cached"], { cwd: unborn }).stdout.toString().trim()).toBe("")

  mkdirSync(join(unborn, "sub"), { recursive: true })
  const sub = join(unborn, "sub")
  const subEmpty = (await capture(sub))!
  writeFileSync(join(sub, "only.txt"), "only\n")
  Bun.spawnSync(["git", "add", "sub/only.txt"], { cwd: unborn })
  await restoreCheckpoint(sub, subEmpty)
  expect(existsSync(sub)).toBe(true)
  expect(existsSync(join(sub, "only.txt"))).toBe(false)

  await expect(restoreCheckpoint(tempFolder("plain-restore"), emptyCheckpoint)).rejects.toThrow("inside a Git repository")
  await expect(restoreCheckpoint(dir, "0".repeat(40))).rejects.toThrow("could not find the Git checkpoint")
})

test("captureRestoreBackup saves tracked edits and untracked files, survives releaseCheckpoints, restores cleanly, and bounds retention", async () => {
  const repo = gitRepo({ "tracked.txt": "base\n" })
  const initial = (await capture(repo.dir))!

  repo.write("tracked.txt", "edit-1\n")
  const b1 = (await captureRestoreBackup(repo.dir, 2))!
  repo.write("tracked.txt", "edit-2\n")
  const b2 = (await captureRestoreBackup(repo.dir, 2))!
  repo.write("tracked.txt", "hand-edit-before-restore\n")
  repo.write("untracked-notes.md", "keep me recoverable\n")
  const b3 = (await captureRestoreBackup(repo.dir, 2))!

  const listed = await listRestoreBackups(repo.dir)
  expect(listed.map((entry) => entry.commit)).toEqual([b2, b3])
  expect(listed.some((entry) => entry.commit === b1)).toBe(false)

  await restoreCheckpoint(repo.dir, initial)
  await releaseCheckpoints([])
  expect(readFileSync(join(repo.dir, "tracked.txt"), "utf8")).toBe("base\n")
  expect(existsSync(join(repo.dir, "untracked-notes.md"))).toBe(false)
  expect((await listRestoreBackups(repo.dir)).map((entry) => entry.commit)).toEqual([b2, b3])

  await restoreCheckpoint(repo.dir, b3)
  expect(readFileSync(join(repo.dir, "tracked.txt"), "utf8")).toBe("hand-edit-before-restore\n")
  expect(readFileSync(join(repo.dir, "untracked-notes.md"), "utf8")).toBe("keep me recoverable\n")
})

test("restoreFromBackup restores the newest backup by default, or the one a prefix names, and says when none matches", async () => {
  const repo = gitRepo({ "tracked.txt": "base\n" })
  await expect(restoreFromBackup(repo.dir)).rejects.toThrow("No pre-restore backup snapshots were found")

  repo.write("tracked.txt", "first\n")
  const first = (await captureRestoreBackup(repo.dir))!
  repo.write("tracked.txt", "second\n")
  const second = (await captureRestoreBackup(repo.dir))!
  repo.write("tracked.txt", "after\n")

  expect((await restoreFromBackup(repo.dir)).commit).toBe(second)
  expect(readFileSync(join(repo.dir, "tracked.txt"), "utf8")).toBe("second\n")

  expect((await restoreFromBackup(repo.dir, first.slice(0, 8).toUpperCase())).commit).toBe(first)
  expect(readFileSync(join(repo.dir, "tracked.txt"), "utf8")).toBe("first\n")

  await expect(restoreFromBackup(repo.dir, "zzzzzzzz")).rejects.toThrow('No pre-restore backup matched "zzzzzzzz".')
})

test("capture takes a fresh snapshot even while an earlier read-only snapshot is still in flight", async () => {
  const repo = gitRepo({ "tracked.txt": "v0\n" })
  for (let i = 0; i < 40; i++) repo.write(`f${i}.txt`, `initial-${i}\n`)
  const readonlySnap = snapshot(repo.dir)
  repo.write("tracked.txt", "after-readonly-started\n")
  const [snap, commit] = await Promise.all([readonlySnap, capture(repo.dir)])
  expect(snap).toBeDefined()
  expect(commit).toBeDefined()
  repo.write("tracked.txt", "discarded\n")
  await restoreCheckpoint(repo.dir, commit!)
  expect(readFileSync(join(repo.dir, "tracked.txt"), "utf8")).toBe("after-readonly-started\n")
})
