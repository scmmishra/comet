import { expect, test } from "bun:test"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { useTempHome } from "../../test-support"
import { APP_DATA, geminiHome } from "./home"
import { removeSessionFiles } from "./session-files"

useTempHome()

const ID = "0b6f7c1e-8a2d-4c3b-9e1f-2a3b4c5d6e7f"
const OTHER = "1c7e8d2f-9b3e-4d4c-8f2a-3b4c5d6e7f80"

/** Writes the files agy keeps for a session, and answers their paths. */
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
  // A session already gone is removed without an error.
  await removeSessionFiles(ID)
})

test("removes nothing for an id that is not agy's", async () => {
  const kept = sessionFiles(OTHER)
  await removeSessionFiles("..")
  await removeSessionFiles(`../conversations/${OTHER}`)
  expect(kept.filter((file) => existsSync(file))).toEqual(kept)
})
