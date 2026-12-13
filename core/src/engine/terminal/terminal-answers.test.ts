import { expect, test } from "bun:test"
import type { TerminalHost } from "@comet/protocol"
import { parseColor, TerminalAnswers, validHost } from "./terminal-answers"
import cases_ from "./terminal-cases.json"

const palette = Array.from({ length: 16 }, (_, i) => `#${i.toString(16).repeat(6)}`)
const HOST: TerminalHost = { colors: { foreground: "#1c1d20", background: "#ffffff", palette }, cell: { width: 14, height: 30 } }
const encoder = new TextEncoder()
const parsed = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function answers(host?: TerminalHost, size = { cols: 20, rows: 3 }, wait = 5) {
  const replies: string[] = []
  const screen = new TerminalAnswers(size, () => host, (reply) => replies.push(reply))
  const ask = async (...chunks: string[]) => {
    replies.length = 0
    for (const chunk of chunks) screen.write(encoder.encode(chunk))
    await parsed(wait)
    return replies.join("")
  }
  return { screen, ask }
}

type Step = { write: string } | { resize: { cols: number; rows: number } } | { clear: true }
const { cases } = cases_ as { cases: { name: string; size: { cols: number; rows: number }; steps: Step[]; answer: string }[] }

for (const { name, size, steps, answer } of cases) {
  test(`answers ${name} as the app's emulator does`, async () => {
    const { screen, ask } = answers(undefined, size)
    let heard = ""
    for (const step of steps) {
      if ("write" in step) heard += await ask(step.write)
      else if ("resize" in step) screen.resize(step.resize)
      else screen.clear(() => undefined)
    }
    expect(heard).toBe(answer)
  })
}

test("answers colours from the theme until the program sets its own, ending each answer as its question ended", async () => {
  const { ask } = answers(HOST)
  expect(await ask("\x1b]11;?\x07")).toBe("\x1b]11;rgb:ffff/ffff/ffff\x07")
  expect(await ask("\x1b]10;?\x1b\\")).toBe("\x1b]10;rgb:1c1c/1d1d/2020\x1b\\")
  expect(await ask("\x1b]12;?\x07"), "the cursor takes the text colour").toBe("\x1b]12;rgb:1c1c/1d1d/2020\x07")
  expect(await ask("\x1b]4;4;?;196;?\x07")).toBe("\x1b]4;4;rgb:4444/4444/4444\x07\x1b]4;196;rgb:ffff/0000/0000\x07")
  expect(await ask("\x1b]11;?\x07\x1b]11;#102030\x07\x1b]11;?\x07")).toBe("\x1b]11;rgb:ffff/ffff/ffff\x07\x1b]11;rgb:1010/2020/3030\x07")
  expect(await ask("\x1b]10;rgb:f/80/abcd;?\x07"), "one sequence sets text and asks for the ground").toBe("\x1b]11;rgb:1010/2020/3030\x07")
  expect(await ask("\x1b]10;?\x07")).toBe("\x1b]10;rgb:ffff/8080/abab\x07")
  expect(await ask("\x1b]4;1;#f00;2;#123456789abc\x07\x1b]4;1;?;2;?\x07")).toBe("\x1b]4;1;rgb:f0f0/0000/0000\x07\x1b]4;2;rgb:1212/5656/9a9a\x07")
  expect(await ask("\x1b]104;1\x07\x1b]111\x07\x1b]4;1;?;2;?\x07\x1b]11;?\x07")).toBe("\x1b]4;1;rgb:1111/1111/1111\x07\x1b]4;2;rgb:1212/5656/9a9a\x07\x1b]11;rgb:ffff/ffff/ffff\x07")
  expect(await ask("\x1b]104\x07\x1b]4;2;?\x07")).toBe("\x1b]4;2;rgb:2222/2222/2222\x07")
})

test("a question split across reads ends its answer with the same terminator", async () => {
  const { ask } = answers(HOST)
  expect(await ask("\x1b]11;", "?\x1b", "\\")).toBe("\x1b]11;rgb:ffff/ffff/ffff\x1b\\")
  expect(await ask("\x1b]1", "1;?", "\x07")).toBe("\x1b]11;rgb:ffff/ffff/ffff\x07")
})

test("an OSC with a number longer than any question's asks nothing", async () => {
  const { ask } = answers(HOST, undefined, 100)
  expect(await ask("\x1b]104;1\x07\x1b]110\x07", `\x1b]${"1".repeat(100_000)}`, "1;?\x07\x1b]11;?\x07")).toBe("\x1b]11;rgb:ffff/ffff/ffff\x07")
})

test("bells, titles and other sequences around a question leave its terminator alone", async () => {
  const { ask } = answers(HOST)
  expect(await ask("\x07\x07\x1b]0;title\x07\x1bP$qm\x1b\\\x1b]11;?\x1b\\\x07")).toBe("\x1b]11;rgb:ffff/ffff/ffff\x1b\\")
  expect(await ask("\x1b]2;x\x1b\\\x1b]10;?\x07\x1b\x1b]11;?\x1b\\")).toBe("\x1b]10;rgb:1c1c/1d1d/2020\x07\x1b]11;rgb:ffff/ffff/ffff\x1b\\")
})

test("answers the text area's size, and stays silent on what only a client knows when none has said", async () => {
  expect(await answers(HOST).ask("\x1b[14t\x1b[18t")).toBe("\x1b[4;90;280t\x1b[8;3;20t")
  const { screen, ask } = answers()
  expect(await ask("\x1b[14t\x1b[18t\x1b]11;?\x07\x1b]4;1;?\x07\x1b]4;100;?\x07")).toBe("\x1b[8;3;20t\x1b]4;100;rgb:8787/8787/0000\x07")
  screen.resize({ cols: 30, rows: 5 })
  expect(await ask("\x1b[18t")).toBe("\x1b[8;5;30t")
})

test("leaves unanswered what the app's emulator left unanswered", async () => {
  expect(await answers(HOST).ask("\x1b[>1u\x1b[?u", "\x1b[?6n", "\x1bP$qm\x1b\\")).toBe("")
})

test("reads the colour forms X11 reads, and refuses the rest", () => {
  expect(parseColor("rgb:ff/80/0")).toEqual([255, 128, 0])
  expect(parseColor("rgb:fff/8/abcd")).toEqual([255, 136, 171])
  expect(parseColor("#abc")).toEqual([0xa0, 0xb0, 0xc0])
  expect(parseColor("#102030")).toEqual([0x10, 0x20, 0x30])
  for (const bad of ["", "red", "#12", "#1234", "rgb:1/2", "rgb:12345/0/0", "rgb:g/0/0"]) expect(parseColor(bad)).toBeUndefined()
})

test("takes a client's colours and cell size only in the shape the protocol names", () => {
  expect(validHost(HOST)).toBe(true)
  for (const bad of [null, {}, { ...HOST, cell: { width: 0, height: 30 } }, { ...HOST, cell: { width: 1.5, height: 30 } }, { ...HOST, colors: { ...HOST.colors, palette: palette.slice(1) } }, { ...HOST, colors: { ...HOST.colors, background: "white" } }]) expect(validHost(bad)).toBe(false)
})
