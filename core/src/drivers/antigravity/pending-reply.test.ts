import { expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, useTempHome } from "../../test-support"
import { brainFolder } from "./home"
import { pendingReply } from "./pending-reply"

useTempHome()

let sessions = 0
/** A new session's id, with the folders agy keeps its inbox and transcript in. */
function session() {
  const id = `00000000-0000-0000-0000-${String(++sessions).padStart(12, "0")}`
  mkdirSync(inbox(id), { recursive: true })
  mkdirSync(join(brainFolder(id), ".system_generated", "logs"), { recursive: true })
  return id
}

const inbox = (id: string) => join(brainFolder(id), ".system_generated", "messages")
const message = (id: string, name: string, body: unknown) => writeFileSync(join(inbox(id), `${name}.json`), typeof body === "string" ? body : JSON.stringify(body))
const transcript = (id: string, lines: readonly unknown[]) =>
  writeFileSync(join(brainFolder(id), ".system_generated", "logs", "transcript.jsonl"), lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n")

test("an unread wake in the session's inbox is a reply queued", () => {
  const id = session()
  expect(pendingReply(id)).toBe(false)
  message(id, "m1", { id: "m1", sender: "system", priority: "MESSAGE_PRIORITY_LOW" })
  expect(pendingReply(id)).toBe(false)
  message(id, "m2", { id: "m2", sender: "system", priority: "MESSAGE_PRIORITY_HIGH" })
  expect(pendingReply(id)).toBe(true)
  // agy marks what it read in `read.json`, by the file's name or the message's id.
  writeFileSync(join(inbox(id), "read.json"), JSON.stringify({ m2: true }))
  expect(pendingReply(id)).toBe(false)
  message(id, "file-3", { id: "m3", priority: "MESSAGE_PRIORITY_HIGH" })
  writeFileSync(join(inbox(id), "read.json"), JSON.stringify({ m2: true, m3: true }))
  expect(pendingReply(id)).toBe(false)
})

test("a wake agy took but has not replied to yet, as the transcript's last step, is a reply queued", () => {
  const id = session()
  transcript(id, [{ step_index: 0, type: "USER_INPUT", content: "hi" }, { step_index: 1, type: "PLANNER_RESPONSE", content: "Started." }])
  expect(pendingReply(id)).toBe(false)
  transcript(id, [{ step_index: 0, type: "PLANNER_RESPONSE" }, { step_index: 1, type: "SYSTEM_MESSAGE", content: "<message priority=MESSAGE_PRIORITY_HIGH>Command done</message>" }])
  expect(pendingReply(id)).toBe(true)
  transcript(id, [{ step_index: 1, type: "SYSTEM_MESSAGE", content: "Command done" }])
  expect(pendingReply(id)).toBe(true)
  transcript(id, [{ step_index: 1, type: "SYSTEM_MESSAGE", content: "<message priority=MESSAGE_PRIORITY_LOW>FYI</message>" }])
  expect(pendingReply(id)).toBe(false)
})

test("says no when it cannot tell: no files, files in a shape it does not know, links, or an id that is not agy's", () => {
  expect(pendingReply("00000000-0000-0000-0000-999999999999")).toBe(false)
  expect(pendingReply("../../etc")).toBe(false)

  const broken = session()
  message(broken, "m1", "{ not json")
  message(broken, "m2", ["MESSAGE_PRIORITY_HIGH"])
  transcript(broken, ["{ not json", "SYSTEM_MESSAGE"])
  expect(pendingReply(broken)).toBe(false)

  // Read receipts it cannot read prove nothing, so nothing is queued.
  const receipts = session()
  message(receipts, "m1", { id: "m1", priority: "MESSAGE_PRIORITY_HIGH" })
  writeFileSync(join(inbox(receipts), "read.json"), JSON.stringify(["m1"]))
  expect(pendingReply(receipts)).toBe(false)

  const linked = session()
  const elsewhere = tempFolder("agy-inbox")
  writeFileSync(join(elsewhere, "m1.json"), JSON.stringify({ priority: "MESSAGE_PRIORITY_HIGH" }))
  symlinkSync(join(elsewhere, "m1.json"), join(inbox(linked), "m1.json"))
  expect(pendingReply(linked)).toBe(false)
})
