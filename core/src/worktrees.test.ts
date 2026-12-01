import { afterAll, beforeAll, expect, test } from "bun:test"
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { gitRepo, tempFolder, useTempHome } from "./test-support"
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
})

test("matches a folder across checkouts of one repo, and not across repos", () => {
  const { repo, worktree } = repoWithWorktree()
  expect(matchingFolder(join(repo.dir, "app"), worktree)).toBe(join(worktree, "app"))
  expect(samePath(matchingFolder(join(worktree, "app"), repo.dir)!, join(repo.dir, "app"))).toBe(true)
  expect(matchingFolder(repo.dir, gitRepo({ "b.txt": "b\n" }).dir)).toBeUndefined()
})

test("lists the repo's checkouts, the main one first, each at the project's folder", async () => {
  const { repo, worktree } = repoWithWorktree()
  const listed = await listWorktrees(join(worktree, "app"))
  expect(listed.map((found) => [found.main, found.branch])).toEqual([
    [true, "main"],
    [false, "side"],
  ])
  expect(samePath(listed[0]!.path, join(repo.dir, "app"))).toBe(true)
  expect(samePath(listed[1]!.path, join(worktree, "app"))).toBe(true)
  expect(await listWorktrees(tempFolder("plain"))).toEqual([])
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
  for (const script of ["rm a.txt; exit 1", "git switch -q -c elsewhere; exit 1"]) {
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
  expect(await worktreeLosses(worktree)).toEqual({ uncommitted: 0, ignored: false })
  // The tab may work in a subfolder, and a user may have set status to hide new files.
  repo.git("config", "status.showUntrackedFiles", "no")
  writeFileSync(join(worktree, "new.txt"), "new\n")
  mkdirSync(join(worktree, "folder"))
  for (const name of ["one.txt", "tw\no.txt"]) writeFileSync(join(worktree, "folder", name), "new\n")
  Bun.spawnSync(["git", "init", "-q", join(worktree, "nested")])
  expect(await worktreeLosses(join(worktree, "app"))).toEqual({ uncommitted: 4, ignored: false })
  Bun.spawnSync(["git", "update-index", "--skip-worktree", "app/a.ts"], { cwd: worktree })
  writeFileSync(join(worktree, "app", "a.ts"), "edited\n")
  writeFileSync(join(repo.dir, ".git", "info", "exclude"), ".env.local\n")
  writeFileSync(join(worktree, ".env.local"), "key\n")
  expect(await worktreeLosses(worktree)).toEqual({ uncommitted: 5, ignored: true })
})

test("does not walk an ignored folder to count what a removal loses", async () => {
  const { worktree } = repoWithWorktree()
  writeFileSync(join(worktree, ".gitignore"), "node_modules\n")
  const inside = join(worktree, "node_modules", "pkg")
  mkdirSync(inside, { recursive: true })
  const log = join(tempFolder("trace"), "perf")
  process.env.GIT_TRACE2_PERF = log
  try {
    expect(await worktreeLosses(worktree)).toEqual({ uncommitted: 1, ignored: true })
  } finally {
    delete process.env.GIT_TRACE2_PERF
  }
  // Git visited the root and app, and neither node_modules nor pkg.
  expect(readFileSync(log, "utf8")).toMatch(/directories-visited:2\b/)
})

test("has no count of what a removal loses when Git cannot say", async () => {
  const { repo, worktree } = repoWithWorktree()
  writeFileSync(join(repo.dir, ".git", "worktrees", "side", "index"), "not an index")
  expect(await worktreeLosses(worktree)).toEqual({ ignored: false })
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
})
