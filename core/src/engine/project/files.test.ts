import { expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { findNamedFile, openableFile, openInEditor, readForView } from "./files"
import { gitRepo, tempFolder, until, useTempHome } from "../../test-support"

useTempHome()

const dir = tempFolder("files")
mkdirSync(join(dir, "src"))
writeFileSync(join(dir, "src", "a.ts"), "")
const elsewhere = tempFolder("elsewhere")
writeFileSync(join(elsewhere, "report.md"), "")
const bin = tempFolder("bin")

const STAMP = expect.any(String) as unknown as string

test("resolves relative paths in the project, and opens a file outside it", () => {
  expect(openableFile(dir, "src/a.ts")).toBe(join(dir, "src", "a.ts"))
  expect(openableFile(dir, "./src/a.ts")).toBe(join(dir, "src", "a.ts"))
  expect(openableFile(dir, join(elsewhere, "report.md"))).toBe(join(elsewhere, "report.md"))
  expect(openableFile(dir, `${elsewhere}/../${elsewhere.split("/").at(-1)}/report.md`)).toBe(join(elsewhere, "report.md"))
})

test("refuses folders and missing files", () => {
  expect(openableFile(dir, "src")).toBeUndefined()
  expect(openableFile(dir, elsewhere)).toBeUndefined()
  expect(openableFile(dir, "src/missing.ts")).toBeUndefined()
})

test("reads a file for the panel: text whole, an image as an image, binary as binary, and a long file to its last full line", async () => {
  writeFileSync(join(dir, "café.txt"), "héllo\nworld\n")
  expect(await readForView(dir, "café.txt")).toEqual({ path: join(dir, "café.txt"), stamp: STAMP, text: "héllo\nworld\n" })
  const text = await readForView(dir, "café.txt")
  expect(await readForView(dir, "café.txt", text.stamp)).toEqual({ path: join(dir, "café.txt"), stamp: text.stamp!, unchanged: true })
  writeFileSync(join(dir, "café.txt"), "changed\n")
  expect((await readForView(dir, "café.txt", text.stamp)).text).toBe("changed\n")
  writeFileSync(join(dir, "shot.PNG"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
  const shot = await readForView(dir, "shot.PNG")
  expect(shot).toMatchObject({ path: join(dir, "shot.PNG"), image: true, mediaType: "image/png", data: "iVBORwAB" })
  expect(await readForView(dir, "shot.PNG", shot.stamp)).toEqual({ path: join(dir, "shot.PNG"), image: true, stamp: shot.stamp!, unchanged: true })
  expect(await readForView(dir, "shot.PNG", "other")).toMatchObject({ data: "iVBORwAB", stamp: shot.stamp })
  writeFileSync(join(dir, "data.bin"), Buffer.from([0x01, 0x00, 0x02]))
  expect(await readForView(dir, "data.bin")).toEqual({ path: join(dir, "data.bin"), stamp: STAMP, binary: true })
  writeFileSync(join(dir, "long.log"), `${"x".repeat(99)}\n`.repeat(10_050))
  const long = await readForView(dir, "long.log")
  expect(long).toMatchObject({ truncated: true })
  expect(long.text!.length).toBe(1_000_000)
  expect(long.text!.endsWith("x\n")).toBe(true)
  writeFileSync(join(dir, "megabyte.log"), "x".repeat(1_000_000))
  expect(await readForView(dir, "megabyte.log")).toEqual({ path: join(dir, "megabyte.log"), stamp: STAMP, text: "x".repeat(1_000_000) })
})

test("shows the start of a long file that is all one line, cut at a whole character", async () => {
  // Each é is two bytes, and the brace before them leaves the last one cut in half at the megabyte.
  writeFileSync(join(dir, "one-line.json"), `{${"é".repeat(600_000)}`)
  expect(await readForView(dir, "one-line.json")).toEqual({ path: join(dir, "one-line.json"), stamp: STAMP, text: `{${"é".repeat(499_999)}`, truncated: true })
  writeFileSync(join(dir, "bom.json"), `\uFEFF${"x".repeat(1_000_000)}`)
  expect(await readForView(dir, "bom.json")).toEqual({ path: join(dir, "bom.json"), stamp: STAMP, text: `\uFEFF${"x".repeat(999_997)}`, truncated: true })
})

test("reads a missing path or a folder for the panel as missing", async () => {
  expect(await readForView(dir, "src/gone.ts")).toEqual({ path: join(dir, "src", "gone.ts"), missing: true })
  expect(await readForView(dir, "src")).toEqual({ path: join(dir, "src"), missing: true })
  expect(await readForView(dir, "~/comet-gone.md")).toEqual({ path: join(homedir(), "comet-gone.md"), missing: true })
})

test("finds the one file a shortened path or a bare name names, and keeps the path as written otherwise", async () => {
  const { dir: repo, write } = gitRepo({
    "app/views/api/models/_contact.json.jbuilder": "",
    "app/models/contact.rb": "",
    "enterprise/app/models/contact.rb": "",
    "README.md": "",
    ".gitignore": "/report.md\n",
    "docs/report.md": "",
  })
  write("notes/draft.md", "")
  write("report.md", "")
  const at = (path: string) => join(repo, path)

  expect(await findNamedFile(repo, "README.md")).toBe(at("README.md"))
  expect(await findNamedFile(repo, "report.md")).toBe(at("report.md"))
  expect(await findNamedFile(repo, "api/models/_contact.json.jbuilder")).toBe(at("app/views/api/models/_contact.json.jbuilder"))
  expect(await findNamedFile(repo, "_contact.json.jbuilder")).toBe(at("app/views/api/models/_contact.json.jbuilder"))
  expect(await findNamedFile(repo, "draft.md")).toBe(at("notes/draft.md"))
  expect(await findNamedFile(repo, "models/contact.rb")).toBe(at("models/contact.rb"))
  expect(await findNamedFile(repo, "ontact.rb")).toBe(at("ontact.rb"))
  expect(await findNamedFile(repo, "./_contact.json.jbuilder")).toBe(at("_contact.json.jbuilder"))
  expect(await findNamedFile(repo, "/elsewhere/README.md")).toBe("/elsewhere/README.md")
})

test("drops the project's own folders from a path that repeats them", async () => {
  const { dir: repo } = gitRepo({ "packages/web/src/a.ts": "" })
  const web = join(repo, "packages", "web")
  expect(await findNamedFile(web, "packages/web/src/a.ts")).toBe(join(web, "src", "a.ts"))
  expect(await findNamedFile(web, "web/src/a.ts")).toBe(join(web, "src", "a.ts"))
})

test("opens a file in the editor at a line, and in the default text editor when the editor cannot start", async () => {
  const opened = join(bin, "opened")
  for (const name of ["zed", "edit", "open"]) writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${opened}"\n`, { mode: 0o755 })
  const lines = () => (existsSync(opened) ? readFileSync(opened, "utf8").trim().split("\n") : [])
  const saved = { PATH: process.env.PATH, COMET_EDITOR: process.env.COMET_EDITOR }
  process.env.PATH = `${bin}:${saved.PATH}`
  delete process.env.COMET_EDITOR
  const file = join(dir, "src", "a.ts")
  try {
    openInEditor(file, 12)
    await until(() => lines().length === 1)
    process.env.COMET_EDITOR = "edit"
    openInEditor(file)
    await until(() => lines().length === 2)
    process.env.COMET_EDITOR = join(bin, "missing")
    openInEditor(file, 3)
    await until(() => lines().length === 3)
  } finally {
    process.env.PATH = saved.PATH
    if (saved.COMET_EDITOR === undefined) delete process.env.COMET_EDITOR
    else process.env.COMET_EDITOR = saved.COMET_EDITOR
  }
  expect(lines()).toEqual([`zed ${file}:12`, `edit ${file}`, `open -t ${file}`])
})
