import { expect, test } from "bun:test"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../../test-support"
import { Transcript } from "./transcript"

/**
 * Writes a transcript of the given lines in a new project, in a temporary Claude config folder.
 * Each line follows the one before it. Answers the project, the session and each line's uuid.
 */
function writeTranscript(lines: readonly Record<string, unknown>[]) {
  process.env.CLAUDE_CONFIG_DIR ??= tempFolder("claude")
  const project = realpathSync(tempFolder("sessions"))
  const folder = join(process.env.CLAUDE_CONFIG_DIR, "projects", project.replace(/[^a-zA-Z0-9]/g, "-"))
  mkdirSync(folder, { recursive: true })
  const sessionId = crypto.randomUUID()
  const uuids = lines.map(() => crypto.randomUUID())
  const entries = lines.map((line, index) =>
    JSON.stringify({ ...line, uuid: uuids[index], parentUuid: uuids[index - 1] ?? null, sessionId, cwd: project, timestamp: new Date(Date.now() + index).toISOString() }),
  )
  writeFileSync(join(folder, `${sessionId}.jsonl`), `${entries.join("\n")}\n`)
  return { project, sessionId, uuids }
}

const user = (text: string) => ({ type: "user", message: { role: "user", content: text } })
const assistant = (text: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } })
/**
 * A message the user sent while a turn ran. Claude Code stores it as an attachment, not as a message.
 * The SDK reads it back as the user's message only once a reply follows it.
 */
const steer = (text: string) => ({ type: "attachment", attachment: { type: "queued_command", prompt: text } })

test("a rewind to a steer that follows another steer resumes before both, as the CLI cannot resume at a steer", async () => {
  const { project, sessionId, uuids } = writeTranscript([user("Fix the login form"), assistant("Working on it."), steer("Also check the signup form"), steer("And the reset form"), assistant("Checked all three.")])
  expect((await Transcript.read(project, sessionId)).before(uuids[3]!)).toBe(uuids[1])
})

test("a rewind to a steer resumes at the message before it", async () => {
  const { project, sessionId, uuids } = writeTranscript([user("Fix the login form"), assistant("Working on it."), steer("Also check the signup form"), assistant("Checked both.")])
  expect((await Transcript.read(project, sessionId)).before(uuids[2]!)).toBe(uuids[1])
})
