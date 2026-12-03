import { expect, test } from "bun:test"
import { TerminalOutput } from "./terminal-output"

/** An output whose time passes only when the test says so. */
function output() {
  const sent: string[] = []
  let due: (() => void) | undefined
  const made = new TerminalOutput(
    (data) => sent.push(data),
    (_, then) => {
      due = then
      return () => (due = undefined)
    },
  )
  const pass = () => {
    const then = due
    due = undefined
    then?.()
  }
  return { made, sent, pass, waits: () => due !== undefined }
}

test("sends the first output at once and gathers what follows", () => {
  const { made, sent, pass, waits } = output()
  made.push("")
  expect([sent, waits()]).toEqual([[], false])
  made.push("l")
  expect(sent).toEqual(["l"])
  made.push("s")
  made.push("\r\n")
  expect(sent).toEqual(["l"])
  pass()
  expect(sent).toEqual(["l", "s\r\n"])
  pass()
  expect(waits()).toBe(false)
  made.push("$ ")
  expect(sent).toEqual(["l", "s\r\n", "$ "])
})

test("ends with all that came, in order, and nothing after", () => {
  const { made, sent, waits } = output()
  for (const data of ["a", "b", "c"]) made.push(data)
  made.end()
  expect(sent).toEqual(["a", "bc"])
  expect(waits()).toBe(false)
})

test("ends and drops quietly when nothing was gathered", () => {
  const { made, sent, waits } = output()
  made.drop()
  made.end()
  expect([sent, waits()]).toEqual([[], false])
  made.push("a")
  expect(sent).toEqual(["a"])
})
