import { expect, setSystemTime, test } from "bun:test"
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

test("sends the list of files again only once it changed", async () => {
  const { dir, write } = gitRepo({ "a.md": "", "src/b.ts": "" }), start = Date.now()
  try {
    const first = await listFiles(dir)
    expect(first).toEqual({ paths: ["a.md", "src/b.ts"], stamp: expect.any(String) })
    expect(await listFiles(dir, first.stamp)).toEqual({ paths: [], stamp: first.stamp, unchanged: true })
    write("c.md", "")
    setSystemTime(new Date(start + 6_000))
    const next = await listFiles(dir, first.stamp)
    expect([...next.paths].sort()).toEqual(["a.md", "c.md", "src/b.ts"])
    expect(next.stamp).not.toBe(first.stamp)
  } finally {
    setSystemTime()
  }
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
