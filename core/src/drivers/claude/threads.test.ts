import { getSessionMessages } from "@anthropic-ai/claude-agent-sdk"
import { expect, test } from "bun:test"
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../../test-support"
import { claudeThreads as createClaudeThreads } from "./threads"

const claudeThreads = createClaudeThreads()

type TranscriptEntry = { readonly user: string } | { readonly assistant: string } | { readonly compacted: true }

function claudeTranscript(entries: readonly TranscriptEntry[], gitBranch?: string) {
  process.env.CLAUDE_CONFIG_DIR ??= tempFolder("claude")
  const project = realpathSync(tempFolder("sessions"))
  const folder = join(process.env.CLAUDE_CONFIG_DIR, "projects", project.replace(/[^a-zA-Z0-9]/g, "-"))
  mkdirSync(folder, { recursive: true })
  const sessionId = crypto.randomUUID()
  const uuids = entries.map(() => crypto.randomUUID())
  const lines = entries.map((entry, index) => {
    const base = { uuid: uuids[index], parentUuid: uuids[index - 1] ?? null, sessionId, cwd: project, ...(gitBranch ? { gitBranch } : {}), timestamp: new Date(Date.now() + index).toISOString() }
    if ("compacted" in entry) return JSON.stringify({ type: "system", subtype: "compact_boundary", content: "Conversation compacted", ...base })
    const message = "user" in entry ? { role: "user", content: entry.user } : { role: "assistant", content: [{ type: "text", text: entry.assistant }] }
    const type = "user" in entry ? "user" : "assistant"
    return JSON.stringify({ type, uuid: uuids[index], parentUuid: uuids[index - 1] ?? null, sessionId, cwd: project, ...(gitBranch ? { gitBranch } : {}), timestamp: new Date(Date.now() + index).toISOString(), message })
  })
  const file = join(folder, `${sessionId}.jsonl`)
  writeFileSync(file, `${lines.join("\n")}\n`)
  return { project, sessionId, file, uuids }
}

const TWO_TURNS: readonly TranscriptEntry[] = [{ user: "Fix the login form" }, { assistant: "Fixed it." }, { user: "Now add a test" }, { assistant: "Added one." }]

test("renames a thread, and the thread list shows the new name", async () => {
  const { project, sessionId } = claudeTranscript([{ user: "Fix the login form" }])
  await claudeThreads.rename!(project, sessionId, "Login fix")
  expect((await claudeThreads.list([project])).map((thread) => [thread.id, thread.title])).toEqual([[sessionId, "Login fix"]])
})

test("forks a thread into a new one, and keeps the original", async () => {
  const { project, sessionId } = claudeTranscript([{ user: "Fix the login form" }])
  const copy = await claudeThreads.fork!(project, sessionId, { title: "Fix the login form (fork)" })
  expect(copy).not.toBe(sessionId)
  expect((await claudeThreads.list([project])).map((thread) => thread.id).sort()).toEqual([sessionId, copy].sort())
})

test("forks a thread from a message: the copy ends with that message's turn", async () => {
  const { project, sessionId, uuids } = claudeTranscript(TWO_TURNS)
  const copy = await claudeThreads.fork!(project, sessionId, { title: "Copy", messageId: uuids[0] })
  expect((await getSessionMessages(copy, { dir: project })).map((message) => message.type)).toEqual(["user", "assistant"])
})

test("deletes a thread's transcript", async () => {
  const { project, sessionId, file } = claudeTranscript([{ user: "Fix the login form" }])
  await claudeThreads.delete!(project, sessionId)
  expect(existsSync(file)).toBe(false)
})

test("rewinds to before a message: the thread resumes at the message before it", async () => {
  const { project, sessionId, uuids } = claudeTranscript(TWO_TURNS)
  expect(await claudeThreads.rewind!(project, sessionId, uuids[2]!)).toEqual({ empty: false, resumeAt: uuids[1] })
})

test("a rewind to the first message leaves nothing to resume", async () => {
  const { project, sessionId, uuids } = claudeTranscript(TWO_TURNS)
  expect(await claudeThreads.rewind!(project, sessionId, uuids[0]!)).toEqual({ empty: true })
})

test("refuses to rewind to a message that is not one the user sent", async () => {
  const { project, sessionId, uuids } = claudeTranscript(TWO_TURNS)
  await expect(claudeThreads.rewind!(project, sessionId, uuids[1]!)).rejects.toThrow("could not find that message")
})

test("lists a thread with the branch and the folder it started in", async () => {
  const { project, sessionId } = claudeTranscript([{ user: "Fix the login form" }], "login-fix")
  expect(await claudeThreads.list([project])).toMatchObject([{ id: sessionId, branch: "login-fix", dir: project }])
})

test("reads a thread's history back, with a compaction at its boundary", async () => {
  const { project, sessionId, uuids } = claudeTranscript([...TWO_TURNS.slice(0, 2), { compacted: true }, { user: "This session is being continued from a previous conversation. Summary." }, ...TWO_TURNS.slice(2)])
  const items = await claudeThreads.history(project, sessionId)
  expect(items.flatMap((item) => ("text" in item ? [[item.type, item.text]] : []))).toEqual([
    ["user", "Fix the login form"],
    ["text", "Fixed it."],
    ["user", "Now add a test"],
    ["text", "Added one."],
  ])
  expect(items.filter((item) => item.type === "compaction").map((item) => item.id)).toEqual([`compaction:${uuids[2]}`])
})

test("says when a thread's last message was written, and gives another stamp once the CLI adds a turn to it", async () => {
  const { project, sessionId, file, uuids } = claudeTranscript(TWO_TURNS)
  const first = await claudeThreads.changedAt!(project, sessionId)
  expect(first!.at).toBe(Date.parse(JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1)!).timestamp))
  const later = new Date(Date.now() + 60_000)
  utimesSync(file, later, later)
  expect(await claudeThreads.changedAt!(project, sessionId)).toEqual(first)

  const uuid = crypto.randomUUID()
  appendFileSync(file, `${JSON.stringify({ type: "user", uuid, parentUuid: uuids.at(-1), sessionId, cwd: project, timestamp: new Date().toISOString(), message: { role: "user", content: "From the terminal" } })}\n`)
  expect((await claudeThreads.changedAt!(project, sessionId))!.stamp).not.toBe(first!.stamp)
  expect((await claudeThreads.history(project, sessionId)).at(-1)).toMatchObject({ type: "user", id: uuid, text: "From the terminal" })
  expect(await claudeThreads.changedAt!(project, crypto.randomUUID())).toBeUndefined()
})
