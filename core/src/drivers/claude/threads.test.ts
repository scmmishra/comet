import { getSessionMessages } from "@anthropic-ai/claude-agent-sdk"
import { expect, test } from "bun:test"
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../../test-support"
import { claudeThreads as createClaudeThreads } from "./threads"

const claudeThreads = createClaudeThreads()

/** One entry of a Claude transcript: a message the user sent, Claude's text reply, or the boundary of a compaction. */
type TranscriptEntry = { readonly user: string } | { readonly assistant: string } | { readonly compacted: true }

/**
 * A Claude transcript in a new project, kept in a temporary Claude config folder for the file's tests.
 * Each entry follows the one before it. The project's path is resolved, as Claude Code names its folder
 * after the real path. A branch, when given, is the one each entry ran on. Answers the project, the session, the transcript's file and each entry's uuid.
 */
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

/** Two turns: the user's message and Claude's reply, twice. */
const TWO_TURNS: readonly TranscriptEntry[] = [{ user: "Fix the login form" }, { assistant: "Fixed it." }, { user: "Now add a test" }, { assistant: "Added one." }]

test("renames a thread, and the thread list shows the new name", async () => {
  const { project, sessionId } = claudeTranscript([{ user: "Fix the login form" }])
  await claudeThreads.rename!(project, sessionId, "Login fix")
  expect((await claudeThreads.list(project)).map((thread) => [thread.id, thread.title])).toEqual([[sessionId, "Login fix"]])
})

test("forks a thread into a new one, and keeps the original", async () => {
  const { project, sessionId } = claudeTranscript([{ user: "Fix the login form" }])
  const copy = await claudeThreads.fork!(project, sessionId, { title: "Fix the login form (fork)" })
  expect(copy).not.toBe(sessionId)
  expect((await claudeThreads.list(project)).map((thread) => thread.id).sort()).toEqual([sessionId, copy].sort())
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
  expect(await claudeThreads.list(project)).toMatchObject([{ id: sessionId, branch: "login-fix", dir: project }])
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
  // The boundary names the compaction, not the summary that follows it.
  expect(items.filter((item) => item.type === "compaction").map((item) => item.id)).toEqual([`compaction:${uuids[2]}`])
})
