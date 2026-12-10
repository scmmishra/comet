import { expect, test } from "bun:test"
import type { ThreadItem } from "@comet/protocol"
import { stripPromptWrappers, unwrapUserItem } from "./prompt-wrappers"

const handoff = (body: string) => `<comet-handoff>\n${body}\n</comet-handoff>\n\n`
const context = (body: string) => `<comet-context>\n${body}\n</comet-context>\n\n`
const skill = (body: string) => `<comet-skill>\nSkill: review\nDirectory: /repo\n\n${body}\n</comet-skill>\n\n`

const MESSAGE = "/review src/main.ts"

test("strips a single handoff, context, or skill wrapper", () => {
  expect(stripPromptWrappers(handoff("[User]\nearlier") + MESSAGE)).toBe(MESSAGE)
  expect(stripPromptWrappers(context("[User]\nearlier") + MESSAGE)).toBe(MESSAGE)
  expect(stripPromptWrappers(skill("Inspect closely.") + MESSAGE)).toBe(MESSAGE)
})

test("strips stacked wrappers in either order", () => {
  expect(stripPromptWrappers(handoff("earlier") + skill("Inspect.") + MESSAGE)).toBe(MESSAGE)
  expect(stripPromptWrappers(context("earlier") + skill("Inspect.") + MESSAGE)).toBe(MESSAGE)
  expect(stripPromptWrappers(skill("Inspect.") + handoff("earlier") + MESSAGE)).toBe(MESSAGE)
  expect(stripPromptWrappers(skill("Inspect.") + context("earlier") + MESSAGE)).toBe(MESSAGE)
})

test("leaves plain text and unclosed wrappers unchanged", () => {
  expect(stripPromptWrappers(MESSAGE)).toBe(MESSAGE)
  for (const unclosed of ["<comet-handoff>\nnot ours", "<comet-context>\nnot ours", "<comet-skill>\nnot ours"]) {
    expect(stripPromptWrappers(unclosed)).toBe(unclosed)
  }
})

test("unwrapUserItem passes other items and plain user items through by reference, and strips wrapped user items", () => {
  const reply: ThreadItem = { type: "text", id: "x1", text: handoff("earlier") + MESSAGE, done: true }
  expect(unwrapUserItem(reply)).toBe(reply)
  const plain: ThreadItem = { type: "user", id: "u1", text: MESSAGE }
  expect(unwrapUserItem(plain)).toBe(plain)
  const wrapped: ThreadItem = { type: "user", id: "u2", text: context("earlier") + skill("Inspect.") + MESSAGE }
  expect(unwrapUserItem(wrapped)).toEqual({ type: "user", id: "u2", text: MESSAGE })
})
