import { afterAll, beforeAll, expect, test } from "bun:test"
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { gitRepo, tempFolder, useTempHome } from "../../test-support"
import { createWorktree, listWorktrees, mainCheckout, matchingFolder, removeWorktree, samePath, slug, worktreeLosses } from "./worktrees"

useTempHome()

// A removal never reaches the user's own folder. Later files' tests read the real one.
const home = process.env.HOME
beforeAll(() => void (process.env.HOME = tempFolder("user")))
afterAll(() => void (process.env.HOME = home))

/** For a repo with no hook to fail. */
const noHook = (detail: string) => {
  throw new Error(detail)
}

/** A repo with a subfolder, and a worktree of it on the branch `side`. */
function repoWithWorktree() {
  const repo = gitRepo({ "app/a.ts": "one\n" })
  const worktree = join(tempFolder("worktree"), "side")
  repo.git("worktree", "add", "-q", "-b", "side", worktree)
  return { repo, worktree }
}

test("finds the main checkout of a worktree and of a folder in it, and leaves other folders as they are", () => {
  const { repo, worktree } = repoWithWorktree()
  expect(mainCheckout(repo.dir)).toBe(repo.dir)
  expect(samePath(mainCheckout(worktree), repo.dir)).toBe(true)
  expect(samePath(mainCheckout(join(worktree, "app")), join(repo.dir, "app"))).toBe(true)
  const plain = tempFolder("plain")
  expect(mainCheckout(plain)).toBe(plain)
  // A `.git` file that names no Git folder leaves the folder as it is.
  const broken = tempFolder("broken")
  writeFileSync(join(broken, ".git"), "not a link\n")
  expect(mainCheckout(broken)).toBe(broken)
})

test("a worktree of a bare repo is its own main checkout, and is listed as the only checkout", async () => {
  const bare = join(tempFolder("bare"), "repo.git")
  Bun.spawnSync(["git", "clone", "-q", "--bare", gitRepo({ "a.txt": "one\n" }).dir, bare])
  const worktree = join(tempFolder("worktree"), "side")
  Bun.spawnSync(["git", "worktree", "add", "-q", "-b", "side", worktree], { cwd: bare })
  expect(mainCheckout(worktree)).toBe(worktree)
  expect(await listWorktrees(worktree)).toEqual([{ path: worktree, main: false, branch: "side" }])
})

test("matches a folder across checkouts of one repo, and not across repos", () => {
  const { repo, worktree } = repoWithWorktree()
  expect(matchingFolder(join(repo.dir, "app"), worktree)).toBe(join(worktree, "app"))
  expect(samePath(matchingFolder(join(worktree, "app"), repo.dir)!, join(repo.dir, "app"))).toBe(true)
  expect(matchingFolder(repo.dir, gitRepo({ "b.txt": "b\n" }).dir)).toBeUndefined()
  const plain = tempFolder("plain")
  expect(matchingFolder(plain, worktree)).toBeUndefined()
  expect(matchingFolder(repo.dir, plain)).toBeUndefined()
})

test("lists the repo's checkouts, the main one first, each at the project's folder", async () => {
  const { repo, worktree } = repoWithWorktree()
  const listed = await listWorktrees(join(worktree, "app"))
  expect(listed.map((found) => [found.main, found.branch])).toEqual([
    [true, "main"],
    [false, "side"],
  ])
  expect(samePath(listed[0]!.path, join(repo.dir, "app"))).toBe(true)
  // The folder asked about keeps its spelling, though the temp folder goes through a link.
  expect(listed[1]!.path).toBe(join(worktree, "app"))
  expect(await listWorktrees(tempFolder("plain"))).toEqual([])
  const broken = tempFolder("broken")
  writeFileSync(join(broken, ".git"), "not a link\n")
  expect(await listWorktrees(broken)).toEqual([])
})

test("lists a worktree on a detached HEAD with no branch, and leaves out one whose link Git lost", async () => {
  const { repo, worktree } = repoWithWorktree()
  const detached = join(tempFolder("worktree"), "detached")
  repo.git("worktree", "add", "-q", "--detach", detached)
  rmSync(join(worktree, ".git"))
  const listed = await listWorktrees(repo.dir)
  expect(listed.map((found) => [found.main, found.branch])).toEqual([
    [true, "main"],
    [false, undefined],
  ])
  expect(samePath(listed[1]!.path, detached)).toBe(true)
})

test("makes a worktree under Comet's folder on a branch named from the words, and a second one beside it", async () => {
  const repo = gitRepo({ "app/a.ts": "one\n" })
  const made = await createWorktree(join(repo.dir, "app"), "Fix the login form!", noHook)
  expect(made).toBe(join(process.env.COMET_HOME!, "worktrees", basename(repo.dir), "fix-the-login-form", "app"))
  expect(existsSync(join(made, "a.ts"))).toBe(true)
  expect(repo.git("branch", "--list", "comet/*")).toContain("comet/fix-the-login-form")
  const again = await createWorktree(repo.dir, "Fix the login form", noHook)
  expect(basename(again)).toBe("fix-the-login-form-2")
})

test("names a new worktree past a branch that stays from a removed one, and past a folder someone else made", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  await removeWorktree(await createWorktree(repo.dir, "Try it", noHook))
  expect(basename(await createWorktree(repo.dir, "Try it", noHook))).toBe("try-it-2")
  const taken = join(process.env.COMET_HOME!, "worktrees", basename(repo.dir), "try-it-3")
  mkdirSync(taken)
  writeFileSync(join(taken, "keep.txt"), "keep\n")
  expect(basename(await createWorktree(repo.dir, "Try it", noHook))).toBe("try-it-4")
  expect(readdirSync(taken)).toEqual(["keep.txt"])
})

test("makes no worktree outside a repo, from a folder that is not committed or from a repo with no commit", async () => {
  await expect(createWorktree(tempFolder("plain"), "Try it", noHook)).rejects.toThrow("only in a Git repo")
  const repo = gitRepo({ "a.txt": "one\n" })
  repo.write("notes/todo.md", "later\n")
  await expect(createWorktree(join(repo.dir, "notes"), "Try it", noHook)).rejects.toThrow("would not have notes")
  // Git makes nothing in the folder, so the folder goes and Git's own message reaches the user.
  const unborn = tempFolder("unborn")
  Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: unborn })
  await expect(createWorktree(unborn, "Try it", noHook)).rejects.toThrow(/^git worktree failed/)
  expect(readdirSync(join(process.env.COMET_HOME!, "worktrees", basename(unborn)))).toEqual([])
})

test("says why it cannot make a worktree's folder", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const home = join(process.env.COMET_HOME!, "worktrees", basename(repo.dir))
  mkdirSync(home, { recursive: true })
  chmodSync(home, 0o555)
  try {
    await expect(createWorktree(repo.dir, "Try it", noHook)).rejects.toThrow("EACCES")
  } finally {
    chmodSync(home, 0o755)
  }
})

/** Gives a repo a post-checkout hook that runs `script`. */
const postCheckout = (dir: string, script: string) => writeFileSync(join(dir, ".git", "hooks", "post-checkout"), `#!/bin/sh\n${script}\n`, { mode: 0o755 })

test("uses a worktree whose post-checkout hook failed, and says what the hook said", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  postCheckout(repo.dir, "echo made > untracked.txt; echo no luck >&2; exit 1")
  const told: string[] = []
  const made = await createWorktree(repo.dir, "Try it", (detail) => told.push(detail))
  expect(existsSync(join(made, "a.txt"))).toBe(true)
  expect(told).toHaveLength(1)
  expect(told[0]).toContain("no luck")
})

test("worktrees made at once from the same words each get their own, and a failed one leaves no empty folder", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const made = await Promise.allSettled(Array.from({ length: 4 }, () => createWorktree(repo.dir, "Try it", noHook)))
  const folders = made.flatMap((one) => (one.status === "fulfilled" ? [one.value] : []))
  expect(new Set(folders).size).toBe(folders.length)
  expect(readdirSync(join(process.env.COMET_HOME!, "worktrees", basename(repo.dir))).length).toBe(folders.length)
  expect(folders.length).toBeGreaterThan(0)
})

test("names the folder that stays when a failed hook left its checkout incomplete or on another branch", async () => {
  for (const script of ["rm a.txt; exit 1", "git switch -q -c elsewhere; exit 1", "rm .git; exit 1"]) {
    const repo = gitRepo({ "a.txt": "one\n" })
    postCheckout(repo.dir, script)
    const folder = join(process.env.COMET_HOME!, "worktrees", basename(repo.dir), "try-it")
    const told: string[] = []
    await expect(createWorktree(repo.dir, "Try it", (detail) => told.push(detail))).rejects.toThrow(`The worktree stays at ${folder}`)
    expect(existsSync(folder)).toBe(true)
    expect(told).toEqual([])
  }
})

test("removes a worktree and keeps its branch, but never the main checkout", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const made = await createWorktree(repo.dir, "Try it", noHook)
  await Bun.write(join(made, "draft.txt"), "uncommitted\n")
  await removeWorktree(made)
  expect(existsSync(made)).toBe(false)
  expect(repo.git("branch", "--list", "comet/try-it")).toContain("comet/try-it")
  await expect(removeWorktree(repo.dir)).rejects.toThrow("main checkout")
})

test("a removal that stops partway leaves a worktree Git knows, and a retry removes it", async () => {
  const { repo, worktree } = repoWithWorktree()
  const stuck = join(worktree, "app", "stuck")
  mkdirSync(stuck)
  writeFileSync(join(stuck, "a.txt"), "one\n")
  chmodSync(stuck, 0o555)
  try {
    await expect(removeWorktree(join(worktree, "app"))).rejects.toThrow("Git still knows the worktree")
    expect((await listWorktrees(repo.dir)).map((found) => found.branch)).toEqual(["main", "side"])
    expect(existsSync(join(worktree, ".git"))).toBe(true)
  } finally {
    chmodSync(stuck, 0o755)
  }
  await removeWorktree(join(worktree, "app"))
  expect(existsSync(worktree)).toBe(false)
  expect(repo.git("worktree", "list", "--porcelain")).not.toContain("side")
})

test("a removal that cannot delete the worktree's own folder puts its link back", async () => {
  const { repo, worktree } = repoWithWorktree()
  chmodSync(dirname(worktree), 0o555)
  try {
    await expect(removeWorktree(worktree)).rejects.toThrow("Git still knows the worktree")
    expect(repo.git("-C", worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("side")
  } finally {
    chmodSync(dirname(worktree), 0o755)
  }
  await removeWorktree(worktree)
  expect(existsSync(worktree)).toBe(false)
})

test("a removal deletes links, never what they lead to", async () => {
  const { worktree } = repoWithWorktree()
  const outside = tempFolder("outside")
  writeFileSync(join(outside, "keep.txt"), "keep\n")
  symlinkSync(outside, join(worktree, "link"))
  symlinkSync(outside, join(worktree, "app", "link"))
  const alias = join(tempFolder("alias"), "alias")
  symlinkSync(worktree, alias)
  await removeWorktree(alias)
  expect(existsSync(worktree)).toBe(false)
  expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep\n")
})

test("counts what a removal loses in the whole checkout, and says when ignored files go too", async () => {
  const { repo, worktree } = repoWithWorktree()
  expect(await worktreeLosses(worktree)).toEqual({ uncommitted: 0, ignored: false, branch: "side", repos: [] })
  // The tab may work in a subfolder, and a user may have set status to hide new files.
  repo.git("config", "status.showUntrackedFiles", "no")
  writeFileSync(join(worktree, "new.txt"), "new\n")
  mkdirSync(join(worktree, "folder"))
  for (const name of ["one.txt", "tw\no.txt"]) writeFileSync(join(worktree, "folder", name), "new\n")
  Bun.spawnSync(["git", "init", "-q", join(worktree, "nested")])
  expect(await worktreeLosses(join(worktree, "app"))).toEqual({ uncommitted: 3, ignored: false, branch: "side", repos: ["nested"] })
  Bun.spawnSync(["git", "update-index", "--skip-worktree", "app/a.ts"], { cwd: worktree })
  writeFileSync(join(worktree, "app", "a.ts"), "edited\n")
  writeFileSync(join(repo.dir, ".git", "info", "exclude"), ".env.local\n")
  writeFileSync(join(worktree, ".env.local"), "key\n")
  expect(await worktreeLosses(worktree)).toEqual({ uncommitted: 4, ignored: true, branch: "side", repos: ["nested"] })
})

test("does not walk an ignored folder to count what a removal loses", async () => {
  const { worktree } = repoWithWorktree()
  writeFileSync(join(worktree, ".gitignore"), "node_modules\n")
  const inside = join(worktree, "node_modules", "pkg")
  mkdirSync(inside, { recursive: true })
  const log = join(tempFolder("trace"), "perf")
  process.env.GIT_TRACE2_PERF = log
  try {
    expect(await worktreeLosses(worktree)).toEqual({ uncommitted: 1, ignored: true, branch: "side", repos: [] })
  } finally {
    delete process.env.GIT_TRACE2_PERF
  }
  // Git visited the root and app, and neither node_modules nor pkg.
  expect(readFileSync(log, "utf8")).toMatch(/directories-visited:2\b/)
})

test("has no count of what a removal loses when Git cannot say", async () => {
  const { repo, worktree } = repoWithWorktree()
  writeFileSync(join(repo.dir, ".git", "worktrees", "side", "index"), "not an index")
  expect(await worktreeLosses(worktree)).toEqual({ ignored: false, branch: "side" })
})

/** Commits a change to the worktree's one file, and returns a way to run Git there. */
function committer(dir: string) {
  const run = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, env: { ...process.env, GIT_EDITOR: "true" } })
  const commit = (text: string) => {
    writeFileSync(join(dir, "app", "a.ts"), text)
    run("commit", "-qam", text.trim())
  }
  return { run, commit }
}

test("on a detached HEAD, counts the commits that no branch, tag or remote branch has", async () => {
  const { worktree } = repoWithWorktree()
  const { run, commit } = committer(worktree)
  run("switch", "-q", "--detach")
  const losses = () => worktreeLosses(join(worktree, "app"))
  expect(await losses()).toEqual({ uncommitted: 0, ignored: false, commits: 0, repos: [] })
  commit("two\n")
  commit("three\n")
  expect(await losses()).toEqual({ uncommitted: 0, ignored: false, commits: 2, repos: [] })
  // Another kind of ref, such as Comet's own checkpoints, keeps nothing the user can find.
  run("update-ref", "refs/other/kept", "HEAD")
  expect(await losses()).toMatchObject({ commits: 2 })
  run("tag", "kept", "HEAD~1")
  expect(await losses()).toMatchObject({ commits: 1 })
  run("update-ref", "refs/remotes/origin/kept", "HEAD")
  expect(await losses()).toMatchObject({ commits: 0 })
})

test("counts the commits of a detached HEAD when Git cannot count files, and has no count when it cannot count commits", async () => {
  const { repo, worktree } = repoWithWorktree()
  const { run, commit } = committer(worktree)
  run("switch", "-q", "--detach")
  commit("two\n")
  const gitDir = join(repo.dir, ".git", "worktrees", "side")
  writeFileSync(join(gitDir, "index"), "not an index")
  expect(await worktreeLosses(worktree)).toEqual({ ignored: false, commits: 1 })
  writeFileSync(join(gitDir, "HEAD"), `${"1".repeat(40)}\n`)
  expect(await worktreeLosses(worktree)).toEqual({ ignored: false })
})

/** Gives `main` a commit that conflicts with the worktree's, and returns the worktree's Git. */
function diverged() {
  const { repo, worktree } = repoWithWorktree()
  repo.write("other.ts", "main\n")
  repo.git("add", ".")
  repo.git("commit", "-qm", "main moved")
  return { worktree, ...committer(worktree) }
}

test("counts the commits a rebase has made, and those a rebase of a detached HEAD has left", async () => {
  const onBranch = diverged()
  onBranch.commit("two\n")
  onBranch.commit("three\n")
  onBranch.run("rebase", "--exec", "false", "main")
  // The branch still has both commits. Only the rebased one is nowhere else.
  expect(await worktreeLosses(onBranch.worktree)).toEqual({ uncommitted: 0, ignored: false, commits: 1, repos: [] })
  const detached = diverged()
  detached.run("switch", "-q", "--detach")
  detached.commit("two\n")
  detached.commit("three\n")
  detached.run("rebase", "--exec", "false", "main")
  expect(await worktreeLosses(detached.worktree)).toEqual({ uncommitted: 0, ignored: false, commits: 3, repos: [] })
})

test("counts the commits a bisect has stepped back from", async () => {
  const onBranch = diverged()
  for (const text of ["two\n", "three\n", "four\n", "five\n"]) onBranch.commit(text)
  onBranch.run("bisect", "start", "HEAD", "HEAD~4")
  expect(await worktreeLosses(onBranch.worktree)).toEqual({ uncommitted: 0, ignored: false, commits: 0, repos: [] })
  const detached = diverged()
  detached.run("switch", "-q", "--detach")
  for (const text of ["two\n", "three\n", "four\n", "five\n"]) detached.commit(text)
  detached.run("bisect", "start", "HEAD~1", "HEAD~4")
  expect(await worktreeLosses(detached.worktree)).toEqual({ uncommitted: 0, ignored: false, commits: 4, repos: [] })
})

test("removes no worktree that holds another checkout", async () => {
  const { repo, worktree } = repoWithWorktree()
  writeFileSync(join(repo.dir, ".git", "info", "exclude"), ".claude\n")
  const inner = join(worktree, ".claude", "worktrees", "in")
  repo.git("worktree", "add", "-q", "-b", "in", inner)
  await expect(removeWorktree(worktree)).rejects.toThrow(inner)
  expect(existsSync(join(inner, "app", "a.ts"))).toBe(true)
  repo.git("worktree", "remove", inner)
  await removeWorktree(worktree)
  expect(existsSync(worktree)).toBe(false)
})

test("removes no locked worktree, no copy of one and no folder Git does not list", async () => {
  const { repo, worktree } = repoWithWorktree()
  const copy = join(tempFolder("copy"), "copy")
  cpSync(worktree, copy, { recursive: true })
  await expect(removeWorktree(copy)).rejects.toThrow("does not list")
  expect(existsSync(join(copy, "app", "a.ts"))).toBe(true)
  repo.git("worktree", "lock", worktree)
  await expect(removeWorktree(worktree)).rejects.toThrow("locked")
  expect(existsSync(join(worktree, "app", "a.ts"))).toBe(true)
})

test("names a branch from a message's first words, cut at a word", () => {
  expect(slug("Add tests for the login form, then the signup form")).toBe("add-tests-for-the-login-form-then-the")
  expect(slug("?!")).toMatch(/^[0-9a-f]{8}$/)
  expect(slug("abcdefghij abcdefghij abcdefghij abcdefg more")).toBe("abcdefghij-abcdefghij-abcdefghij-abcdefg")
})

test("counts the edits a rebase set aside", async () => {
  const { worktree, commit, run } = diverged()
  commit("two\n")
  writeFileSync(join(worktree, "app", "b.ts"), "tracked\n")
  run("add", ".")
  run("commit", "-qm", "b")
  writeFileSync(join(worktree, "app", "b.ts"), "edited\n")
  run("rebase", "--autostash", "--exec", "false", "main")
  expect(await worktreeLosses(worktree)).toMatchObject({ uncommitted: 1 })
  // A file set aside and edited again is one file.
  writeFileSync(join(worktree, "app", "b.ts"), "edited again\n")
  expect(await worktreeLosses(worktree)).toMatchObject({ uncommitted: 1 })
})

test("names no branch that stays when the branch has no commit", async () => {
  const { repo } = repoWithWorktree()
  const worktree = join(tempFolder("worktree"), "fresh")
  repo.git("worktree", "add", "-q", "--orphan", "-b", "fresh", worktree)
  expect(await worktreeLosses(worktree)).toEqual({ uncommitted: 0, ignored: false, commits: 0, repos: [] })
})

test("names the repos inside the worktree that go with it, and a submodule only when its commits are nowhere else", async () => {
  const { worktree } = repoWithWorktree()
  const { run } = committer(worktree)
  const library = gitRepo({ "lib.ts": "one\n" })
  run("-c", "protocol.file.allow=always", "submodule", "add", "-q", library.dir, "sub")
  run("commit", "-qm", "submodule")
  // A submodule's Git folder is no worktree's.
  expect(mainCheckout(join(worktree, "sub"))).toBe(join(worktree, "sub"))
  expect(await worktreeLosses(worktree)).toEqual({ uncommitted: 0, ignored: false, branch: "side", repos: [] })
  writeFileSync(join(worktree, "app", ".gitignore"), "cache/\n")
  for (const path of ["nested/deep", "app/cache"]) {
    mkdirSync(join(worktree, path), { recursive: true })
    Bun.spawnSync(["git", "init", "-q"], { cwd: join(worktree, path) })
    writeFileSync(join(worktree, path, "f.ts"), "f\n")
  }
  expect(await worktreeLosses(worktree)).toEqual({ uncommitted: 1, ignored: true, branch: "side", repos: ["app/cache", "nested/deep"] })
  committer(join(worktree, "sub")).run("commit", "-q", "--allow-empty", "-m", "unpushed")
  expect(await worktreeLosses(worktree)).toMatchObject({ uncommitted: 2, repos: ["app/cache", "nested/deep", "sub"] })
})

test("says a worktree Git no longer knows is not one it can remove", async () => {
  const { repo, worktree } = repoWithWorktree()
  rmSync(join(repo.dir, ".git", "worktrees", "side"), { recursive: true })
  await expect(removeWorktree(join(worktree, "app"))).rejects.toThrow(`Git no longer knows ${worktree} as a worktree`)
  expect(existsSync(join(worktree, "app", "a.ts"))).toBe(true)
  await expect(removeWorktree(repo.dir)).rejects.toThrow("main checkout")
  const plain = tempFolder("plain")
  await expect(removeWorktree(plain)).rejects.toThrow(`Git no longer knows ${plain} as a worktree`)
  const broken = tempFolder("broken")
  writeFileSync(join(broken, ".git"), "not a link\n")
  await expect(removeWorktree(broken)).rejects.toThrow(`Git no longer knows ${broken} as a worktree`)
})
