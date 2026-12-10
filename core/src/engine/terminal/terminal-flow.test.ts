import { describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { LIMIT, TerminalFlow } from "./terminal-flow"
import { Terminals } from "./terminals"
import { until } from "../../test-support"

describe.skipIf(process.platform !== "darwin")("macOS tcflow terminal flow control", () => {
test("stops a terminal the app falls behind on, and starts it once the app caught up", () => {
  const heard: string[] = []
  const flow = new TerminalFlow({ stop: () => heard.push("stop"), start: () => heard.push("start") })
  // A terminal that was never stopped is not started.
  flow.taken(1)
  expect(heard).toEqual([])
  flow.came("x".repeat(LIMIT))
  expect(heard).toEqual([])
  flow.came("é")
  expect(heard).toEqual(["stop"])
  flow.came("a program that heard Ctrl+C started it")
  expect(heard).toEqual(["stop", "stop"])
  flow.taken(LIMIT / 4)
  expect(heard).toEqual(["stop", "stop"])
  flow.taken(LIMIT / 2)
  flow.taken(1)
  expect(heard).toEqual(["stop", "stop", "start"])
  flow.taken(LIMIT)
  flow.came("x".repeat(LIMIT))
  expect(heard.length).toBe(3)
})

test("starts a stopped terminal once no more than half the limit waits", () => {
  const heard: string[] = []
  const flow = new TerminalFlow({ stop: () => heard.push("stop"), start: () => heard.push("start") })
  flow.came("x".repeat(LIMIT + 1))
  flow.taken(LIMIT / 2)
  expect(heard).toEqual(["stop"])
  flow.taken(1)
  expect(heard).toEqual(["stop", "start"])
})

test("a terminal the app falls behind on prints nothing more until the app takes its output", async () => {
  let byteCount = 0
  const terminals = new Terminals({ output: (_, data) => (byteCount += data.byteLength), exit: () => {} })
  terminals.open("t1", tmpdir(), 80, 24)
  terminals.input("t1", "yes\r")
  // Stopped output stays the same over several reads in a row. A terminal that runs on grows between any two.
  let seen = -1
  let still = 0
  await until(() => {
    still = byteCount > LIMIT && byteCount === seen ? still + 1 : 0
    seen = byteCount
    return still >= 10
  })
  terminals.taken("t1", byteCount)
  const taken = byteCount
  await until(() => byteCount > taken)
  terminals.input("t1", "\x03")
  terminals.closeAll()
})

test("a stopped terminal hears Ctrl+C, and the next command loses nothing", async () => {
  let output = ""
  let byteCount = 0
  const dec = new TextDecoder()
  let taking = false
  const terminals = new Terminals({
    output: (id, data) => {
      byteCount += data.byteLength
      output += dec.decode(data, { stream: true })
      if (taking) terminals.taken(id, data.byteLength)
    },
    exit: () => {},
  })
  terminals.open("t1", tmpdir(), 80, 24)
  terminals.input("t1", "yes\r")
  await until(() => byteCount > LIMIT)
  terminals.input("t1", "\x03")
  taking = true
  terminals.taken("t1", byteCount)
  // `sed` shows each line once, so the count says that none was lost. The kernel may send a line's carriage
  // return twice when the write waits on a full terminal, so the count ignores carriage returns.
  terminals.input("t1", `seq 200000 | sed 's/$/;/'; echo "=$((40+2))="\r`)
  await until(() => output.includes("=42="))
  expect(output.replaceAll("\r", "").split(";\n").length - 1).toBe(200000)
  terminals.closeAll()
})
})
