import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs"
import * as fs from "node:fs"
import * as files from "node:fs/promises"
import { basename, join } from "node:path"
import * as environment from "../../platform/environment"
import { instanceHome } from "../../platform/data-files"
import { gitRepo, repoWithWorktree, tempFolder, until, useTempHome } from "../../test-support"
import { finishRemovals, moveAway, unfinishedRemovals } from "./removals"
import { createWorktree, isBeingRemoved, listWorktrees, removeWorktree, requireRemovable } from "./worktrees"

useTempHome()
afterEach(() => void mock.restore())

const removedHome = () => join(instanceHome(), "removed-worktrees")
const branches = async (dir: string) => (await listWorktrees(dir)).map((found) => found.branch)
const noFailure = (detail: string) => { throw new Error(detail) }

function holdDeletes() {
  const held = Promise.withResolvers<void>(), { rm } = files
  spyOn(files, "rm").mockImplementation(async (...args) => { await held.promise; return rm(...args) })
  return held.resolve
}

test("a removed worktree is gone from its place and from Git before its files are deleted, and its path is free at once", async () => {
  const repo = gitRepo({ "a.txt": "one\n" }), made = await createWorktree(repo.dir, "Try it", noFailure), release = holdDeletes()
  writeFileSync(join(made, "draft.txt"), "draft\n")
  await removeWorktree(await requireRemovable(made), noFailure)
  expect([existsSync(made), isBeingRemoved(made)]).toEqual([false, false])
  expect(repo.git("worktree", "list", "--porcelain")).not.toContain("try-it")
  expect(unfinishedRemovals()).toHaveLength(1)

  repo.git("branch", "-D", "comet/try-it")
  expect(await createWorktree(repo.dir, "Try it", noFailure)).toBe(made)
  release()
  await until(() => unfinishedRemovals().length === 0)
  expect(readdirSync(made).sort()).toEqual([".git", "a.txt"])
  expect(repo.git("-C", made, "status", "--porcelain")).toBe("")
})

test("says where the files of a removed worktree stay when they cannot be deleted, and the next start deletes them", async () => {
  const { repo, worktree } = repoWithWorktree(), stuck = join(worktree, "app", "stuck"), stays = Promise.withResolvers<string>()
  mkdirSync(stuck)
  writeFileSync(join(stuck, "a.txt"), "one\n")
  chmodSync(stuck, 0o555)
  await removeWorktree(await requireRemovable(worktree), stays.resolve)
  const [folder] = unfinishedRemovals()
  expect(await stays.promise).toContain(folder!)
  expect([existsSync(worktree), await branches(repo.dir)]).toEqual([false, ["main"]])
  chmodSync(join(folder!, "files", "app", "stuck"), 0o755)
  await finishRemovals(unfinishedRemovals())
  expect(readdirSync(removedHome())).toEqual([])
})

test("says so when a program outside Comet makes the folder again before Git forgets the worktree", async () => {
  const { worktree } = repoWithWorktree(), { rename } = files, said: string[] = []
  spyOn(files, "rename").mockImplementation(async (from, to) => { await rename(from, to); mkdirSync(join(worktree, ".next"), { recursive: true }) })
  await removeWorktree(await requireRemovable(worktree), (detail) => said.push(detail))
  expect(said).toEqual([expect.stringContaining("made")])
  expect(readdirSync(worktree)).toEqual([".next"])
  await until(() => unfinishedRemovals().length === 0)
})

test("a start after a crash finishes a removal that Git had not heard of", async () => {
  const { repo, worktree } = repoWithWorktree(), other = join(tempFolder("other"), "gone")
  repo.git("worktree", "add", "-q", "-b", "other", other)
  await files.rename(other, `${other}-moved`)
  await moveAway(await requireRemovable(worktree))
  expect(repo.git("worktree", "list")).toContain("[side]")
  await finishRemovals(unfinishedRemovals())
  expect(readdirSync(removedHome())).toEqual([])
  // Git also lists the user's own worktree whose folder is away, such as one on a volume that is not there. That is not Comet's to forget.
  expect(repo.git("worktree", "list")).toContain("[other]")
  expect(repo.git("worktree", "list")).not.toContain("[side]")
  expect(repo.git("branch", "-D", "side")).toContain("Deleted")
})

test("a start after a crash leaves a worktree that had not moved whole", async () => {
  const { repo, worktree } = repoWithWorktree(), folder = join(removedHome(), crypto.randomUUID())
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, "worktree.json"), JSON.stringify(await requireRemovable(worktree)))
  await finishRemovals(unfinishedRemovals())
  expect(readdirSync(removedHome())).toEqual([])
  expect(await branches(repo.dir)).toEqual(["main", "side"])
  expect(repo.git("-C", worktree, "status", "--porcelain")).toBe("")
})

test("a start after a crash while the record was being saved leaves nothing behind", async () => {
  const { repo, worktree } = repoWithWorktree(), written = spyOn(fs, "writeFileSync"), moved = spyOn(files, "rename").mockImplementation(() => new Promise(() => {}))
  void moveAway(await requireRemovable(worktree))
  await until(() => unfinishedRemovals().length === 1)
  expect(written.mock.calls.map(([path]) => basename(String(path)))).toEqual(["worktree.json"])
  written.mockRestore()
  moved.mockRestore()
  const [folder] = unfinishedRemovals()
  expect(readdirSync(folder!)).toEqual(["worktree.json"])
  writeFileSync(join(folder!, "worktree.json"), '{"root":')
  await finishRemovals(unfinishedRemovals())
  expect(readdirSync(removedHome())).toEqual([])
  expect(await branches(repo.dir)).toEqual(["main", "side"])
})

test("a start after a crash leaves a new worktree at the same path alone", async () => {
  const { repo, worktree } = repoWithWorktree()
  await moveAway(await requireRemovable(worktree))
  repo.git("worktree", "add", "-q", "-f", "-b", "again", worktree)
  await finishRemovals(unfinishedRemovals())
  expect(readdirSync(removedHome())).toEqual([])
  expect(await branches(repo.dir)).toEqual(["main", "again"])
  expect(repo.git("-C", worktree, "status", "--porcelain")).toBe("")
})

test("a start deletes only folders that Comet made, and follows no link", async () => {
  const outside = tempFolder("outside"), keep = join(outside, "keep.txt"), id = () => crypto.randomUUID(), at = (...path: string[]) => join(removedHome(), ...path)
  writeFileSync(keep, "keep\n")
  mkdirSync(join(outside, "files"))
  writeFileSync(join(outside, "worktree.json"), "{}")
  const [link, unknown, own] = [id(), id(), id()]
  mkdirSync(at("notes"), { recursive: true })
  writeFileSync(at("notes", "worktree.json"), "{}")
  symlinkSync(outside, at(link))
  mkdirSync(at(unknown, "files"), { recursive: true })
  mkdirSync(at(own))
  writeFileSync(at(own, "worktree.json"), "cut o")
  symlinkSync(outside, at(own, "files"))
  await finishRemovals(unfinishedRemovals())
  expect(readdirSync(removedHome()).sort()).toEqual([link, "notes", unknown].sort())
  expect(existsSync(at(unknown, "files"))).toBe(true)
  expect(readFileSync(keep, "utf8")).toBe("keep\n")
  await files.rm(removedHome(), { recursive: true })
})

test("deletes nothing in a removed worktree that holds a volume, and the next start tries again", async () => {
  const { worktree } = repoWithWorktree(), folder = (await moveAway(await requireRemovable(worktree)))!, file = join(folder, "files", "app", "a.ts")
  const logged = spyOn(console, "error").mockImplementation(() => {})
  const mount = spyOn(environment, "execOutput").mockResolvedValue({ code: 0, stdout: `/dev/disk9s1 on ${realpathSync(folder)}/files/app (apfs, local, nobrowse)\n`, stderr: "", timedOut: false })
  await finishRemovals(unfinishedRemovals())
  expect(existsSync(file)).toBe(true)
  expect(logged).toHaveBeenCalledTimes(1)
  mount.mockRestore()
  await finishRemovals(unfinishedRemovals())
  expect(readdirSync(removedHome())).toEqual([])
})

test("a start follows no link that took the place of a folder it had listed", async () => {
  const outside = tempFolder("outside"), folder = join(removedHome(), crypto.randomUUID())
  mkdirSync(join(outside, "files"))
  writeFileSync(join(outside, "files", "keep.txt"), "keep\n")
  writeFileSync(join(outside, "worktree.json"), "{}")
  mkdirSync(folder, { recursive: true })
  const listed = unfinishedRemovals()
  rmdirSync(folder)
  symlinkSync(outside, folder)
  await finishRemovals(listed)
  expect(readFileSync(join(outside, "files", "keep.txt"), "utf8")).toBe("keep\n")
  await files.rm(removedHome(), { recursive: true })
})

test("a record that is broken or names another folder deletes nothing there", async () => {
  const { repo, worktree } = repoWithWorktree(), home = tempFolder("person"), gone = join(home, "gone"), listing = repo.git("worktree", "list", "--porcelain")
  writeFileSync(join(home, "keep.txt"), "keep\n")
  const records = ["", "null", "5", "[]", "{", '"text"', "{}", ...[{ root: gone }, { main: repo.dir }, { root: 5, main: 5 }, { root: "side", main: "." }, { root: "--force", main: repo.dir },
    { root: repo.dir, main: repo.dir }, { root: home, main: repo.dir }, { root: worktree, main: repo.dir }, { root: gone, main: repo.dir }, { root: "/", main: "/" }, { root: gone, main: gone }].map((r) => JSON.stringify(r))]
  for (const record of records) {
    const folder = join(removedHome(), crypto.randomUUID())
    mkdirSync(join(folder, "files"), { recursive: true })
    writeFileSync(join(folder, "worktree.json"), record)
  }
  await finishRemovals(unfinishedRemovals())
  expect(readdirSync(removedHome())).toEqual([])
  expect(readdirSync(home)).toEqual(["keep.txt"])
  expect(repo.git("worktree", "list", "--porcelain")).toBe(listing)
  expect([repo.git("status", "--porcelain"), repo.git("-C", worktree, "status", "--porcelain")]).toEqual(["", ""])
})

test("a worktree with a volume mounted inside does not move, since macOS could not unmount the volume after that", async () => {
  const { worktree } = repoWithWorktree(), removable = await requireRemovable(worktree), mounted = join(removable.root, "Data")
  const mount = spyOn(environment, "execOutput").mockResolvedValue({ code: 0, stdout: `/dev/disk9s1 on ${mounted} (apfs, local, nobrowse)\n`, stderr: "", timedOut: false })
  expect(await moveAway(removable)).toBeUndefined()
  mount.mockResolvedValue({ code: 1, stdout: "", stderr: "", timedOut: false })
  expect(await moveAway(removable)).toBeUndefined()
  mount.mockResolvedValue({ code: 0, stdout: `/dev/disk9s1 on ${removable.root}-other/Data (apfs, local, nobrowse)\n`, stderr: "", timedOut: false })
  expect(await moveAway(removable)).toBeDefined()
  await finishRemovals(unfinishedRemovals())
})

test("a worktree that cannot move leaves nothing behind and stays as it was", async () => {
  const { repo, worktree } = repoWithWorktree(), removable = await requireRemovable(worktree)
  chmodSync(worktree, 0o555)
  try { expect(await moveAway(removable)).toBeUndefined() } finally { chmodSync(worktree, 0o755) }
  // A home inside the worktree cannot take it either.
  const home = process.env.COMET_HOME
  process.env.COMET_HOME = join(worktree, "home")
  try { expect(await moveAway(removable)).toBeUndefined(); expect(readdirSync(removedHome())).toEqual([]) } finally { process.env.COMET_HOME = home }
  expect(unfinishedRemovals()).toEqual([])
  expect(await branches(repo.dir)).toEqual(["main", "side"])
})
