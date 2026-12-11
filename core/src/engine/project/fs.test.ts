import { expect, test } from "bun:test"
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { tempFolder } from "../../test-support"
import { checkFileExists, listFolders } from "./fs"

// Bun reads the home folder once per process, so the wire test covers what `~` finds.
const home = homedir()

const root = tempFolder("fs-root")
mkdirSync(join(root, "delta"))
mkdirSync(join(root, "Banana", ".git"), { recursive: true })
mkdirSync(join(root, "apple"))
mkdirSync(join(root, "cherry"))
writeFileSync(join(root, "cherry", ".git"), "gitdir: elsewhere\n")
mkdirSync(join(root, ".secret"))
writeFileSync(join(root, "notes.txt"), "")
symlinkSync(join(root, "delta"), join(root, "linked"))
symlinkSync(join(root, "gone"), join(root, "broken"))
symlinkSync(join(root, "notes.txt"), join(root, "file-link"))

test("lists only folders, sorted without case, and marks Git repos", async () => {
  const listing = await listFolders(root)
  expect(listing).toEqual({
    path: root,
    parent: join(root, ".."),
    home,
    entries: [
      { name: "apple", path: join(root, "apple") },
      { name: "Banana", path: join(root, "Banana"), git: true },
      { name: "cherry", path: join(root, "cherry"), git: true },
      { name: "delta", path: join(root, "delta") },
      { name: "linked", path: join(root, "linked") },
    ],
  })
})

test("shows hidden folders only when asked", async () => {
  const listing = await listFolders(root, true)
  expect(listing.entries.map((e) => e.name)).toEqual([".secret", "apple", "Banana", "cherry", "delta", "linked"])
  expect(listing.entries.find((e) => e.name === ".secret")).toEqual({ name: ".secret", path: join(root, ".secret"), hidden: true })
  expect(listing.entries.find((e) => e.name === "delta")?.hidden).toBeUndefined()
})

test("starts at home, and expands ~", async () => {
  for (const path of [undefined, "", "  ", "~"]) {
    const listing = await listFolders(path)
    expect(listing.path).toBe(home)
    expect(listing.home).toBe(home)
  }
  expect((await listFolders("~/comet-missing-folder")).path).toBe(join(home, "comet-missing-folder"))
  expect((await listFolders(join(root, "delta", ".."))).path).toBe(root)
})

test("refuses a relative path instead of reading the core's working folder", async () => {
  for (const path of ["~code", "projects", " projects "]) {
    const listing = await listFolders(path)
    expect(listing).toEqual({ path: path.trim(), home, entries: [], error: "Enter a path starting with / or ~." })
    expect(JSON.stringify(listing)).not.toContain(process.cwd())
  }
})

test("the root has no parent", async () => {
  const listing = await listFolders("/")
  expect(listing.path).toBe("/")
  expect("parent" in listing).toBe(false)
})

test("a missing folder answers an error and no entries", async () => {
  const listing = await listFolders(join(root, "missing"))
  expect(listing).toMatchObject({ path: join(root, "missing"), parent: root, home, entries: [] })
  expect(listing.error).toContain("ENOENT")
  expect((await listFolders(join(root, "notes.txt"))).error).toBeDefined()
})

test("checkFileExists finds a file by absolute, project and home path", () => {
  expect(checkFileExists(join(root, "notes.txt"))).toBe(true)
  expect(checkFileExists("notes.txt", root)).toBe(true)
  expect(checkFileExists("file-link", root)).toBe(true)
})

test("checkFileExists refuses folders, missing files, bad paths and gone projects", () => {
  expect(checkFileExists(join(root, "delta"))).toBe(false)
  expect(checkFileExists("delta", root)).toBe(false)
  expect(checkFileExists(join(root, "missing.txt"))).toBe(false)
  expect(checkFileExists("notes.txt")).toBe(false)
  expect(checkFileExists("~/comet-missing-file.txt")).toBe(false)
  expect(checkFileExists("")).toBe(false)
  expect(checkFileExists(`${join(root, "notes.txt")}\0`)).toBe(false)
  expect(checkFileExists("notes.txt", "relative/project")).toBe(false)
  const gone = tempFolder("fs-gone")
  writeFileSync(join(gone, "a.txt"), "")
  expect(checkFileExists("a.txt", gone)).toBe(true)
  rmSync(gone, { recursive: true })
  expect(checkFileExists("a.txt", gone)).toBe(false)
})

test("a folder this user cannot read neither fails the listing nor a file check inside it", async () => {
  const parent = tempFolder("fs-locked")
  const locked = join(parent, "locked")
  mkdirSync(join(locked, ".git"), { recursive: true })
  writeFileSync(join(locked, "a.txt"), "")
  chmodSync(locked, 0o000)
  try {
    const listing = await listFolders(parent)
    expect(listing.error).toBeUndefined()
    expect(listing.entries).toEqual([{ name: "locked", path: locked }])
    expect(checkFileExists(join(locked, "a.txt"))).toBe(false)
  } finally {
    chmodSync(locked, 0o755)
  }
})
