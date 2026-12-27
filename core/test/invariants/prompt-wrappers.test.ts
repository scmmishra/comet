import { expect, test } from "bun:test"
import { handoffPrompt, notePrompt, outputPrompt, stripPromptWrappers } from "../../src/engine/handoff"
import { createRng } from "./prng"

test("strips what Comet put after a message, whatever the message, the text and the wrappers before it hold", () => {
  const rng = createRng(48), words = ["/review", "Fix it.", "\n\n", "<comet-output>", "</comet-output>", "<comet-task>", " ", "}"]
  const line = () => Array.from({ length: rng.int(1, 6) }, () => rng.pick(words)).join("")
  for (let i = 0; i < 500; i++) {
    const message = `${line()}.`, before = [...(rng.bool() ? [handoffPrompt([{ type: "user", id: "u", text: "earlier" }], "Codex", "")] : []), ...(rng.bool() ? [notePrompt("a note", "")] : [])].join("")
    const sent = `${before}${outputPrompt(message, JSON.stringify({ description: line() }))}`
    expect([sent, stripPromptWrappers(sent)]).toEqual([sent, message])
  }
  for (const typed of ["Read <comet-output>", "\n\n<comet-output>\nnot ours", "It ends\n</comet-output>"]) expect(stripPromptWrappers(typed)).toBe(typed)
})
