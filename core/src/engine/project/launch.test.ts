import { expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, useTempHome } from "../../test-support"
import { consumeLaunch, saveLaunchPrompt } from "./launch"

useTempHome()

const project = tempFolder("launch-project")

function launchFolder() {
  const root = tempFolder("launch")
  const folder = join(root, "launch")
  mkdirSync(folder)
  return { root, folder }
}

test("reads a prompt once, trimmed, and deletes its file", () => {
  const { folder } = launchFolder()
  writeFileSync(join(folder, "abc-123.txt"), "\n  Fix the login bug \n")
  expect(consumeLaunch(project, "abc-123", folder)).toEqual({ dir: project, prompt: "Fix the login bug" })
  expect(existsSync(join(folder, "abc-123.txt"))).toBe(false)
  expect(consumeLaunch(project, "abc-123", folder)).toEqual({ dir: project })
})

test("an empty prompt answers no prompt and still deletes the file", () => {
  const { folder } = launchFolder()
  writeFileSync(join(folder, "empty.txt"), "  \n")
  expect(consumeLaunch(project, "empty", folder)).toEqual({ dir: project })
  expect(existsSync(join(folder, "empty.txt"))).toBe(false)
})

test("reads from the launch folder in Comet's home by default", () => {
  const folder = join(process.env.COMET_HOME!, "launch")
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, "home-id.txt"), "hi")
  expect(consumeLaunch(project, "home-id")).toEqual({ dir: project, prompt: "hi" })
})

test("a folder that is not a project answers an error and leaves the file", () => {
  const { folder } = launchFolder()
  writeFileSync(join(folder, "keep.txt"), "prompt")
  const gone = join(project, "missing")
  expect(consumeLaunch(gone, "keep", folder)).toEqual({ dir: gone, error: `Comet cannot open ${gone}: it is not a folder.` })
  expect(consumeLaunch("relative", "keep", folder).error).toBeDefined()
  expect(readFileSync(join(folder, "keep.txt"), "utf8")).toBe("prompt")
})

test("an id that is not plain reads and deletes nothing", () => {
  const { root, folder } = launchFolder()
  writeFileSync(join(root, "secret.txt"), "secret")
  writeFileSync(join(folder, "secret.txt.txt"), "secret")
  mkdirSync(join(folder, "a"))
  writeFileSync(join(folder, "a", "b.txt"), "secret")
  const long = "a".repeat(65)
  writeFileSync(join(folder, `${long}.txt`), "secret")
  for (const id of ["", "../secret", "a/b", "secret.txt", "a b", long, "%2e%2e"]) expect(consumeLaunch(project, id, folder)).toEqual({ dir: project })
  for (const file of [join(root, "secret.txt"), join(folder, "secret.txt.txt"), join(folder, "a", "b.txt"), join(folder, `${long}.txt`)]) expect(existsSync(file)).toBe(true)
})

test("a 64-character id is plain", () => {
  const { folder } = launchFolder()
  const id = "A-9".repeat(21) + "z"
  writeFileSync(join(folder, `${id}.txt`), "long id")
  expect(consumeLaunch(project, id, folder)).toEqual({ dir: project, prompt: "long id" })
})

test("a saved prompt is read back by its id, from a file only its owner may read", () => {
  const { root } = launchFolder(), folder = join(root, "new", "launch")
  const id = saveLaunchPrompt("Fix the tests", folder)
  expect(statSync(join(folder, `${id}.txt`)).mode & 0o777).toBe(0o600)
  expect(consumeLaunch(project, id, folder)).toEqual({ dir: project, prompt: "Fix the tests" })
})
