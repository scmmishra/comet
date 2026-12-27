import { expect, test } from "bun:test"
import { existsSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, useTempHome } from "../../test-support"
import { childrenOf, childrenOfAsync, removeSessionFiles } from "./brain"
import { APP_DATA, geminiHome } from "./home"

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

test("removes the conversations of a session's subagents too, at any depth, and of no other session's", async () => {
  const [root, child, below, stranger] = ["3a", "3b", "3c", "3d"].map((start) => `${start}000000-0000-4000-8000-000000000001`) as [string, string, string, string]
  const record = (parent: string, name: string) => {
    const folder = join(geminiHome(), APP_DATA, "brain", parent, ".system_generated", "subagents")
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, `${name}.json`), "{}")
  }
  const gone = [root, child, below].flatMap(sessionFiles), kept = [stranger, OTHER].flatMap(sessionFiles)
  for (const [parent, name] of [[root, child], [child, below], [below, root], [stranger, OTHER]] as const) record(parent, name)
  record(root, "notes")
  await removeSessionFiles(root)
  expect(gone.filter((file) => existsSync(file))).toEqual([])
  expect(kept.filter((file) => existsSync(file))).toEqual(kept)
})

test("removes a swarm's workers with the session that leads it, but neither the leader nor the other workers with one of them", async () => {
  const [lead, one, two, below] = ["4a", "4b", "4c", "4d"].map((start) => `${start}000000-0000-4000-8000-000000000001`) as [string, string, string, string]
  const write = (id: string, path: string, body: object) => { const file = join(geminiHome(), APP_DATA, "brain", id, ".system_generated", path); mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify(body)) }
  const member = (id: string, role = "worker") => ({ conversation_id: id, role })
  const all = [lead, one, two, below], files = all.map(sessionFiles), left = () => all.filter((_, i) => files[i]!.some((file) => existsSync(file)))
  for (const id of [lead, one]) write(id, "swarm/members.json", { members: { coordinator: member(lead, "coordinator"), "coder-1": member(one), "coder-2": member(two), odd: member("../escape") } })
  write(two, `subagents/${below}.json`, {})
  await removeSessionFiles(one)
  expect(left()).toEqual([lead, two, below])
  await removeSessionFiles(lead)
  expect(left()).toEqual([])
})

test("follows no link to find a session's subagents", async () => {
  const [other, ...ids] = ["5a", "5b", "5c", "5d"].map((start) => `${start}000000-0000-4000-8000-000000000001`) as [string, ...string[]]
  const kept = sessionFiles(other), app = join(geminiHome(), APP_DATA), outside = tempFolder("outside")
  for (const [i, path] of [".system_generated", ".system_generated/subagents", ".system_generated/swarm"].entries()) {
    const id = ids[i]!, target = join(outside, `${i}`), link = join(app, "brain", id, path)
    for (const folder of ["subagents", "swarm"]) mkdirSync(join(target, folder), { recursive: true })
    mkdirSync(join(link, ".."), { recursive: true })
    for (const folder of [target, join(target, "subagents")]) writeFileSync(join(folder, `${other}.json`), "{}")
    for (const folder of [target, join(target, "swarm")]) writeFileSync(join(folder, "members.json"), JSON.stringify({ members: { lead: { conversation_id: id, role: "coordinator" }, worker: { conversation_id: other, role: "worker" } } }))
    symlinkSync(target, link)
    await removeSessionFiles(id)
    expect(existsSync(join(app, "brain", id))).toBe(false)
    expect({ path, gone: kept.filter((file) => !existsSync(file)) }).toEqual({ path, gone: [] })
  }
})

test("takes only a file agy wrote for a subagent's record, not a link of that name", async () => {
  const [root, child, other] = ["6a", "6b", "6c"].map((start) => `${start}000000-0000-4000-8000-000000000001`) as [string, string, string]
  const folder = join(geminiHome(), APP_DATA, "brain", root, ".system_generated", "subagents"), outside = join(tempFolder("outside"), "record.json")
  const gone = [root, child].flatMap(sessionFiles), kept = sessionFiles(other)
  mkdirSync(folder, { recursive: true })
  for (const file of [join(folder, `${child}.json`), outside]) writeFileSync(file, "{}")
  symlinkSync(outside, join(folder, `${other}.json`))
  expect([childrenOf(root), await childrenOfAsync(root)].map((found) => found?.subagents)).toEqual([[child], [child]])
  await removeSessionFiles(root)
  expect(gone.filter((file) => existsSync(file))).toEqual([])
  expect(kept.filter((file) => existsSync(file))).toEqual(kept)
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
