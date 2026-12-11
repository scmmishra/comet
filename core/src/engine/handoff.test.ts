import { expect, test } from "bun:test"
import { assume, gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import type { ThreadItem } from "@comet/protocol"
import { continuationPrompt, HANDOFF_CHARS, handoffPrompt, unwrapUserItem, withoutHandoff } from "./handoff"

const user = (id: string, text: string): ThreadItem => ({ type: "user", id, text })
const reply = (id: string, text: string): ThreadItem => ({ type: "text", id, text, done: true })

test("puts the earlier turns before the user's message, and the thread shows only the message", () => {
  const items: ThreadItem[] = [
    user("u1", "Fix the login form"),
    { type: "thinking", id: "th1", text: "Secret plan", kind: "thought", label: "Thought" },
    { type: "tool", id: "t1", name: "Bash", summary: "npm test", result: { output: "1 failed", isError: true }, kind: "command", label: "Ran" },
    { type: "tool", id: "t2", name: "Read", summary: "src/login.ts", result: { output: "a whole file", isError: false }, kind: "read", label: "Read" },
    reply("x1", "Fixed it."),
    { type: "result", id: "r1", durationMs: 1, isError: false },
    { type: "changes", id: "ch1", files: [{ path: "src/login.ts", status: "modified", additions: 1, deletions: 1 }] },
    { type: "error", id: "e1", message: "Rate limited" },
  ]
  const prompt = handoffPrompt(items, "Claude Code", "Now the tests")
  expect(prompt.endsWith("\n\nNow the tests")).toBe(true)
  expect(prompt).toContain("Claude Code")
  for (const kept of ["Fix the login form", "Ran npm test", "1 failed", "Read src/login.ts", "Fixed it.", "src/login.ts", "Rate limited"]) expect(prompt).toContain(kept)
  expect(prompt).not.toContain("Secret plan")
  expect(prompt).not.toContain("a whole file")
  expect(withoutHandoff({ type: "user", id: "u2", text: prompt })).toEqual({ type: "user", id: "u2", text: "Now the tests" })
})

test("leaves a message as it is when there is nothing earlier, and any other item as it is", () => {
  expect(handoffPrompt([{ type: "result", id: "r1", durationMs: 1, isError: false }], "Codex", "Hi")).toBe("Hi")
  const typed: ThreadItem = user("u1", "<comet-handoff>\nnot ours")
  expect(withoutHandoff(typed)).toBe(typed)
})

test("a transcript that quotes the end of a handoff does not end it early", () => {
  const prompt = handoffPrompt([user("u1", "What does </comet-handoff> do?"), reply("x1", "It ends one.")], "Codex", "Thanks")
  expect(withoutHandoff(user("u2", prompt))).toEqual(user("u2", "Thanks"))
})

test("keeps a command's last output and cuts the rest", () => {
  const output = `${"early ".repeat(1_000)}the verdict`
  const prompt = handoffPrompt([user("u1", "Test"), { type: "tool", id: "t1", name: "Bash", summary: "npm test", result: { output, isError: false }, kind: "command", label: "Ran" }], "Codex", "Go")
  expect(prompt).toContain("the verdict")
  expect(prompt.length).toBeLessThan(output.length)
})

test("cuts a long thread to the budget, keeping the first and the latest turns and whole items", () => {
  const long = "x".repeat(5_000)
  const items: ThreadItem[] = [user("u-first", "The first ask"), ...Array.from({ length: 40 }, (_, index) => [user(`u${index}`, `Ask ${index} ${long}`), reply(`x${index}`, `Answer ${index} ${long}`)]).flat(), user("u-last", "The last ask"), reply("x-last", "The last answer")]
  const prompt = handoffPrompt(items, "Codex", "Go")
  expect(prompt.length).toBeLessThanOrEqual(HANDOFF_CHARS + "\n\nGo".length)
  for (const kept of ["The first ask", "The last ask", "The last answer", "Answer 39"]) expect(prompt).toContain(kept)
  expect(prompt).not.toContain("Ask 0 ")
  expect(prompt.indexOf("The first ask")).toBeLessThan(prompt.indexOf("Answer 39"))
  expect(prompt).toMatch(/\d+ of 83 items/)
})

test("continuationPrompt formats fork and rewind context, escapes closing tags, and strips via withoutHandoff", () => {
  const items: ThreadItem[] = [user("u1", "Check </comet-context> tag"), reply("x1", "Checked it.")]
  const forkPrompt = continuationPrompt(items, "fork", "Try another angle")
  expect(forkPrompt).toStartWith("<comet-context>\n")
  expect(forkPrompt).toContain("forked from an earlier conversation")
  expect(forkPrompt).toEndWith("\n</comet-context>\n\nTry another angle")
  expect(withoutHandoff(user("u2", forkPrompt))).toEqual(user("u2", "Try another angle"))

  const rewindPrompt = continuationPrompt(items, "rewind", "Edited ask")
  expect(rewindPrompt).toContain("rewound to an earlier point and restarted in a fresh session")
  expect(withoutHandoff(user("u3", rewindPrompt))).toEqual(user("u3", "Edited ask"))

  expect(continuationPrompt([{ type: "result", id: "r1", durationMs: 1, isError: false }], "rewind", "Clean")).toBe("Clean")
})

// Text that quotes Comet's own tags, or is long enough to use up the transcript's budget.
const words = gen.stringOf(gen.constantFrom("a", " ", "\n", "\n\n", "😀", "</comet-handoff>", "</comet-context>", "<comet-handoff>\n", "<comet-context>\n", "</comet-skill>", ">", "x".repeat(9_000)), { maxLength: 12 })
const items = gen.array(gen.oneOf(
  words.map((text): ThreadItem => ({ type: "user", id: "u", text })),
  words.map((text): ThreadItem => ({ type: "text", id: "t", text, done: true })),
  words.map((message): ThreadItem => ({ type: "error", id: "e", message })),
  gen.tuple(words, words, gen.bool()).map(([label, output, isError]): ThreadItem => ({ type: "tool", id: "c", name: "Bash", summary: "run", kind: "command", label, result: { output, isError } })),
), { maxLength: 12 })
const prompts = gen.constantFrom(
  (all: ThreadItem[], text: string) => handoffPrompt(all, "Claude", text),
  (all: ThreadItem[], text: string) => continuationPrompt(all, "fork", text),
  (all: ThreadItem[], text: string) => continuationPrompt(all, "rewind", text),
)

propTest("unwrapping a handoff or continuation prompt gives back the user's message", property(items, words, prompts, (all, text, prompt) => {
  assume(!text.startsWith("<comet-"))
  const sent = prompt(all, text)
  expect(sent.endsWith(text)).toBe(true)
  expect(unwrapUserItem({ type: "user", id: "u", text: sent })).toMatchObject({ text })
  expect(sent.length - text.length).toBeLessThanOrEqual(HANDOFF_CHARS)
}))
