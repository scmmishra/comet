import { expect, test } from "bun:test"
import type { ElicitationRequest } from "../acp/protocol"
import { readForm } from "./questions"

const OTHER = { type: "string", title: "Other" }

/** A form as agy's `ask_question` sends it: each question a choice `qN`, with an "Other" text field `qN_other`, keys in text order. */
const form = (properties: Record<string, unknown>, required?: string[]): ElicitationRequest => ({
  sessionId: "s1",
  toolCallId: "call_1",
  mode: "form",
  message: "Answer 3 questions",
  requestedSchema: { properties, ...(required ? { required } : {}) },
})

const ASK = form({
  q1: { type: "string", title: "Which database?", enum: ["Postgres", "SQLite"] },
  q10: { type: "array", title: "Which checks?", items: { type: "string", enum: ["Lint", "Test"] } },
  q10_other: OTHER,
  q1_other: OTHER,
  q2: { type: "string", title: "Where?", description: "Pick the folder for the new code", oneOf: [{ const: "src", title: "Source", description: "The app" }, { const: "lib" }] },
})

test("asks agy's questions in their order, with multi-select, choices' titles and the question in its title", () => {
  expect(readForm(ASK)?.questions).toEqual([
    { header: "Question 1", question: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }], multiSelect: false },
    { header: "Where?", question: "Pick the folder for the new code", options: [{ label: "Source", description: "The app" }, { label: "lib" }], multiSelect: false },
    { header: "Question 3", question: "Which checks?", options: [{ label: "Lint" }, { label: "Test" }], multiSelect: true },
  ])
})

test("answers with each choice's value, several for a multi-select, and typed text as the question's Other", () => {
  const read = readForm(ASK)!
  expect(read.respond({ "Which database?": "SQLite", "Pick the folder for the new code": "Source", "Which checks?": "Test, Lint" })).toEqual({ action: "accept", content: { q1: "SQLite", q2: "src", q10: ["Test", "Lint"] } })
  expect(read.respond({ "Which database?": "MySQL", "Pick the folder for the new code": "lib", "Which checks?": "Lint, Types" })).toEqual({ action: "accept", content: { q1_other: "MySQL", q2: "lib", q10_other: "Lint, Types" } })
})

test("leaves out an unanswered question, and cancels when it is required or has no Other to take typed text", () => {
  const optional = form({ q1: { type: "string", title: "Which?", enum: ["A"] }, q1_other: OTHER })
  expect(readForm(optional)!.respond({})).toEqual({ action: "accept", content: {} })
  const required = form({ q1: { type: "string", title: "Which?", enum: ["A"] }, q1_other: OTHER }, ["q1"])
  expect(readForm(required)!.respond({})).toEqual({ action: "cancel" })
  const closed = form({ q1: { type: "string", title: "Which?", enum: ["A"] } }, ["q1"])
  expect(readForm(closed)!.respond({ "Which?": "B" })).toEqual({ action: "cancel" })
})

test("tells apart questions that read the same, since the answers come back by question", () => {
  const twice = form({ q1: { type: "string", title: "Sure?", enum: ["Yes"] }, q2: { type: "string", title: "Sure?", enum: ["Yes"] } })
  const read = readForm(twice)!
  expect(read.questions.map((question) => question.question)).toEqual(["Sure?", "Sure? (2)"])
  expect(read.respond({ "Sure?": "Yes", "Sure? (2)": "Yes" })).toEqual({ action: "accept", content: { q1: "Yes", q2: "Yes" } })
})

test("reads no form that is not agy's questions", () => {
  expect(readForm({ ...ASK, mode: "url" })).toBeUndefined()
  expect(readForm(form({}))).toBeUndefined()
  expect(readForm(form({ name: { type: "string", title: "Name" } }))).toBeUndefined()
  expect(readForm(form({ q1: { type: "string", title: "Name" } }))).toBeUndefined()
  expect(readForm(form({ q1: { type: "number", title: "How many?" } }))).toBeUndefined()
  expect(readForm(form({ q1: { type: "string", title: "Which?", enum: ["A", "A"] } }))).toBeUndefined()
  expect(readForm(form({ q1: { type: "string", title: "Which?", enum: ["A"] }, q2_other: OTHER }))).toBeUndefined()
  expect(readForm({ ...form({}), requestedSchema: null })).toBeUndefined()
})
