import { expect, setSystemTime, spyOn, test } from "bun:test"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as gitModule from "../git/git"
import { listFiles, searchFiles } from "./project-files"
import { gitRepo, tempFolder, useTempHome } from "../../test-support"

useTempHome()

const plain = tempFolder("plain")

test("finds files by name before path, leaves ignored files out, and lists shallow files for an empty query", async () => {
  const { dir, write } = gitRepo({
    ".gitignore": "node_modules\n",
    "README.md": "",
    "core/src/main.ts": "",
    "core/src/main.test.ts": "",
    "app/src/domain/main-menu.ts": "",
    "docs/maintaining.md": "",
  })
  write("node_modules/main/index.js", "")
  write("notes.md", "")
  write("x/y.md", "")

  expect((await searchFiles(dir, "main.ts"))[0]).toBe("core/src/main.ts")
  expect(await searchFiles(dir, "main")).toEqual(["core/src/main.ts", "docs/maintaining.md", "core/src/main.test.ts", "app/src/domain/main-menu.ts"])
  expect(await searchFiles(dir, "src/dom")).toEqual(["app/src/domain/main-menu.ts"])
  expect(await searchFiles(dir, "crmn")).toEqual(["core/src/main.ts", "core/src/main.test.ts"])
  expect((await searchFiles(dir, "")).slice(0, 4)).toEqual(["notes.md", "README.md", ".gitignore", "x/y.md"])
})

test("lists names as they are, a conflicted file once, and no nested repo", async () => {
  const { dir, git, write } = gitRepo({ "résumé.md": "", 'say "hi".md': "", "both.md": "one\n" })
  git("switch", "-q", "-c", "other")
  write("both.md", "two\n")
  git("commit", "-qam", "two")
  git("switch", "-q", "main")
  write("both.md", "three\n")
  git("commit", "-qam", "three")
  git("merge", "-q", "other")
  write("new\nline.md", "")
  Bun.spawnSync(["git", "init", "-q", `${dir}/nested`])
  expect((await searchFiles(dir, "")).sort()).toEqual(["both.md", "new\nline.md", "résumé.md", 'say "hi".md'].sort())
})

test("ranks each kind of match above the next, whatever the length of the path", async () => {
  const { dir } = gitRepo({ "very/deep/folder/log": "", "a/deep/logger.ts": "", "x/catalog.ts": "", "log/a.ts": "", "lo/g.ts": "" })
  expect(await searchFiles(dir, "log")).toEqual(["very/deep/folder/log", "a/deep/logger.ts", "x/catalog.ts", "log/a.ts", "lo/g.ts"])
})

test("sends the list of files again only once it changed, and never an earlier one", async () => {
  const { dir, write } = gitRepo({ "a.md": "", "src/b.ts": "" })
  const first = await listFiles(dir)
  expect(first).toEqual({ paths: ["a.md", "src/b.ts"], stamp: expect.any(String) })
  expect(await listFiles(dir, first.stamp)).toEqual({ paths: [], stamp: first.stamp, unchanged: true })
  write("c.md", "")
  const next = await listFiles(dir, first.stamp)
  expect([...next.paths].sort()).toEqual(["a.md", "c.md", "src/b.ts"])
  expect(next.stamp).not.toBe(first.stamp)
  expect((await searchFiles(dir, "c.md"))[0]).toBe("c.md")
})

test("search keeps the list read last, whichever read ends first", async () => {
  const { dir } = gitRepo({ "a.md": "" }), old = Promise.withResolvers<string>()
  setSystemTime(Date.now())
  const spy = spyOn(gitModule, "git").mockImplementationOnce(() => old.promise)
  try {
    const first = listFiles(dir), second = listFiles(dir)
    expect((await second).paths).toEqual(["a.md"])
    old.resolve("? old.md\0")
    expect((await first).paths).toEqual(["old.md"])
    expect(await searchFiles(dir, "")).toEqual(["a.md"])
  } finally {
    spy.mockRestore()
    setSystemTime()
  }
})

test("lists only files that are there, and no submodule", async () => {
  const { dir, git, write } = gitRepo({ "gone.md": "", "staged.md": "", "sparse.md": "", "kept.md": "" })
  const submodule = gitRepo({ "x.md": "" })
  git("-c", "protocol.file.allow=always", "submodule", "add", "-q", submodule.dir, "sub")
  git("update-index", "--skip-worktree", "sparse.md", "kept.md")
  for (const path of ["gone.md", "sparse.md"]) rmSync(join(dir, path))
  git("rm", "-q", "staged.md")
  write("new.md", "")
  write("160000 a.md", "")
  expect([...(await listFiles(dir)).paths].sort()).toEqual([".gitmodules", "160000 a.md", "kept.md", "new.md"])
})

test("says why Git could not list the files, and tries again", async () => {
  const { dir } = gitRepo({ "a.md": "" }), index = join(dir, ".git", "index"), good = readFileSync(index)
  writeFileSync(index, "broken")
  await expect(listFiles(dir)).rejects.toThrow("git ls-files failed")
  await expect(searchFiles(dir, "")).rejects.toThrow("git ls-files failed")
  writeFileSync(index, good)
  expect(await searchFiles(dir, "")).toEqual(["a.md"])
  expect((await listFiles(plain)).paths).toEqual([])
})

test("lists a project's files again only after five seconds, and a folder outside Git as empty", async () => {
  const { dir, write } = gitRepo({ "a.md": "" })
  const start = Date.now()
  setSystemTime(start)
  try {
    expect(await searchFiles(dir, "")).toEqual(["a.md"])
    write("b.md", "")
    setSystemTime(start + 4_999)
    expect(await searchFiles(dir, "")).toEqual(["a.md"])
    setSystemTime(start + 5_000)
    expect(await searchFiles(dir, "")).toEqual(["a.md", "b.md"])
  } finally {
    setSystemTime()
  }
  expect(await searchFiles(plain, "")).toEqual([])
})
