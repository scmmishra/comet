import { expect, test } from "bun:test"
import { existsSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, useTempHome } from "../../test-support"
import { APP_DATA, geminiHome, removeSessionFiles } from "./home"

useTempHome()

const ID = "0b6f7c1e-8a2d-4c3b-9e1f-2a3b4c5d6e7f"
const OTHER = "1c7e8d2f-9b3e-4d4c-8f2a-3b4c5d6e7f80"

function sessionFiles(id: string) {
  const app = join(geminiHome(), APP_DATA)
  const files = [...[".db", ".db-wal", ".db-shm", ".db-journal", ".meta"].map((suffix) => join(app, "conversations", `${id}${suffix}`)), join(app, "brain", id, "plan.md"), join(app, "annotations", `${id}.pbtxt`)]
  for (const file of files) {
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(file, "")
  }
  return files
}

test("removes what agy keeps for one session, and nothing of another", async () => {
  const gone = sessionFiles(ID)
  const kept = sessionFiles(OTHER)
  await removeSessionFiles(ID)
  expect(gone.filter((file) => existsSync(file))).toEqual([])
  expect(existsSync(join(geminiHome(), APP_DATA, "brain", ID))).toBe(false)
  expect(kept.filter((file) => existsSync(file))).toEqual(kept)
  await removeSessionFiles(ID)
})

test("removes nothing outside the folder agy has, also through a link in it", async () => {
  const id = "2d8f9e30-ac4f-4e5d-9a3b-4c5d6e7f8091", outside = tempFolder("outside"), app = join(geminiHome(), APP_DATA)
  const linked = (folder: string) => {
    const target = join(outside, folder)
    mkdirSync(join(target, id), { recursive: true })
    writeFileSync(join(target, id, "notes.md"), "")
    writeFileSync(join(target, `${id}.db`), "")
    return target
  }
  const removed = sessionFiles(id)
  symlinkSync(linked("own"), join(app, "brain", id, "own"))
  await removeSessionFiles(id)
  expect(removed.filter((file) => existsSync(file))).toEqual([])
  expect(existsSync(join(outside, "own", id, "notes.md"))).toBe(true)

  for (const folder of ["brain", "conversations"]) {
    rmSync(join(app, folder), { recursive: true })
    symlinkSync(linked(folder), join(app, folder))
  }
  await removeSessionFiles(id)
  expect([join(outside, "brain", id, "notes.md"), join(outside, "conversations", `${id}.db`)].filter((file) => !existsSync(file))).toEqual([])
  for (const folder of ["brain", "conversations"]) unlinkSync(join(app, folder))
})

test("removes nothing for an id that is not agy's", async () => {
  const kept = sessionFiles(OTHER)
  await removeSessionFiles("..")
  await removeSessionFiles(`../conversations/${OTHER}`)
  expect(kept.filter((file) => existsSync(file))).toEqual(kept)
})
