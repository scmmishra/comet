import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../../test-support"
import { AcpThreadStore } from "./thread-record"

test("saves a session's items once it has an id, lists them by folder, and adds to them on resume", async () => {
  const folder = tempFolder("acp-threads")
  const threads = new AcpThreadStore(() => folder)
  const record = threads.record("/repo")
  record.add({ type: "user", id: "u1", text: "Fix the build\nIt fails on CI" })
  record.add({ type: "text", id: "x1", text: "Look", done: false })
  record.add({ type: "text", id: "x1", text: "Looking", done: true })
  record.add({ type: "permission", id: "p1", requestId: "p1", tool: "Bash", kind: "command", detail: "ls", allowSession: false })
  record.save()
  expect(await threads.list("/repo")).toEqual([])
  record.name("s1")
  record.save()
  threads.record("/other").name("s2")

  expect(await threads.list("/repo")).toEqual([{ id: "s1", title: "Fix the build", updatedAt: expect.any(Number) }])
  expect(await threads.list("/other")).toEqual([])
  expect(await threads.history("/repo", "s1")).toEqual([
    { type: "user", id: "u1", text: "Fix the build\nIt fails on CI" },
    { type: "text", id: "x1", text: "Looking", done: true },
  ])

  const resumed = threads.record("/repo", "s1")
  resumed.add({ type: "user", id: "u2", text: "Again" })
  resumed.save()
  expect((await threads.history("/repo", "s1")).map((item) => item.id)).toEqual(["u1", "x1", "u2"])

  await threads.delete("/repo", "s1")
  expect(await threads.list("/repo")).toEqual([])
  expect(await threads.history("/repo", "s1")).toEqual([])
  // A thread already gone is deleted without an error.
  await threads.delete("/repo", "s1")
})

test("titles a thread by its first user message, and leaves it untitled with none", async () => {
  const folder = tempFolder("acp-threads")
  const threads = new AcpThreadStore(() => folder)
  const titled = threads.record("/repo")
  titled.add({ type: "text", id: "x1", text: "Hello", done: true })
  titled.add({ type: "user", id: "u1", text: "Fix it" })
  titled.name("s1")
  titled.save()
  const untitled = threads.record("/other")
  untitled.add({ type: "text", id: "x2", text: "Hello", done: true })
  untitled.name("s2")
  untitled.save()
  expect((await threads.list("/repo")).map((thread) => thread.title)).toEqual(["Fix it"])
  expect((await threads.list("/other")).map((thread) => thread.title)).toEqual([""])
})

test("forgets items the session took back", async () => {
  const folder = tempFolder("acp-threads")
  const threads = new AcpThreadStore(() => folder)
  const record = threads.record("/repo")
  record.add({ type: "user", id: "u1", text: "Hi" })
  record.add({ type: "text", id: "x1", text: "Not the reply", done: false })
  record.remove(["x1"])
  record.name("s1")
  record.save()
  expect((await threads.history("/repo", "s1")).map((item) => item.id)).toEqual(["u1"])
})

test("resumes a thread that was never saved as an empty one", async () => {
  const folder = tempFolder("acp-threads")
  const threads = new AcpThreadStore(() => folder)
  const resumed = threads.record("/repo", "s9")
  resumed.add({ type: "user", id: "u1", text: "Hi" })
  resumed.save()
  expect((await threads.history("/repo", "s9")).map((item) => item.id)).toEqual(["u1"])
})

test("lists the newest thread first, and skips a file it cannot read", async () => {
  const folder = tempFolder("acp-threads")
  const saved = (updatedAt: number) => JSON.stringify({ dir: "/repo", title: `At ${updatedAt}`, updatedAt, items: [] })
  // Five threads, so the folder's own order is not the newest first by chance.
  for (const [id, updatedAt] of [["a", 1], ["b", 4], ["c", 2], ["d", 5], ["e", 3]] as const) writeFileSync(join(folder, `${id}.json`), saved(updatedAt))
  writeFileSync(join(folder, "broken.json"), "{")
  const threads = new AcpThreadStore(() => folder)
  expect((await threads.list("/repo")).map((thread) => thread.id)).toEqual(["d", "b", "e", "c", "a"])
  // An agent that never saved a thread has no folder yet.
  expect(await new AcpThreadStore(() => join(folder, "missing")).list("/repo")).toEqual([])
})

test("deletes the agent's own files of a thread with Comet's record", async () => {
  const folder = tempFolder("acp-threads")
  const forgotten: string[] = []
  const threads = new AcpThreadStore(() => folder, async (sessionId) => void forgotten.push(sessionId))
  const record = threads.record("/repo")
  record.name("s1")
  record.save()
  await threads.delete("/repo", "s1")
  expect(await threads.list("/repo")).toEqual([])
  expect(forgotten).toEqual(["s1"])
})
