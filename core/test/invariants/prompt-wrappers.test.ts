import { expect, test } from "bun:test"
import { handoffPrompt, notePrompt, outputPrompt, stripPromptWrappers } from "../../src/engine/handoff"
import { createRng } from "./prng"

// Older versions of Comet saved the ask like this, with no tag.
const untagged = (text: string, schema: string) => `${text}\n\nA program reads the result of this turn, not a person.\nWhen the work is done, call the \`submit_output\` tool once with \`json\` set to JSON text matching this JSON Schema:\n${schema}\nIf you could not finish, still submit, with the fields that say so. A rejected submission names what did not fit: correct it and submit again.`

test("strips what Comet put after a message, whatever the message, the text and the wrappers before it hold", () => {
  const rng = createRng(48), words = ["/review", "Fix it.", "\n\n", "<comet-output>", "</comet-output>", "<comet-task>", " ", "}"]
  const line = () => Array.from({ length: rng.int(1, 6) }, () => rng.pick(words)).join("")
  for (let i = 0; i < 500; i++) {
    const message = `${line()}.`, before = [...(rng.bool() ? [handoffPrompt([{ type: "user", id: "u", text: "earlier" }], "Codex", "")] : []), ...(rng.bool() ? [notePrompt("a note", "")] : [])].join("")
    for (const asks of [outputPrompt, untagged]) {
      const sent = `${before}${asks(message, JSON.stringify({ description: line() }))}`
      expect([sent, stripPromptWrappers(sent)]).toEqual([sent, message])
    }
  }
  for (const typed of ["Read <comet-output>", "\n\n<comet-output>\nnot ours", "It ends\n</comet-output>", `${untagged("Quote", "{}")} Why?`]) expect(stripPromptWrappers(typed)).toBe(typed)
})
