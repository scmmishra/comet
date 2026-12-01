import { expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { LIMIT, TerminalFlow } from "./terminal-flow"
import { Terminals } from "./terminals"
import { until } from "./test-support"

test("stops a terminal the app falls behind on, and starts it once the app caught up", () => {
  const heard: string[] = []
  const flow = new TerminalFlow({ stop: () => heard.push("stop"), start: () => heard.push("start") })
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

test("a stopped terminal hears Ctrl+C, and the next command loses nothing", async () => {
  let output = ""
  let taking = false
  const terminals = new Terminals({
    output: (id, data) => {
      output += data
      if (taking) terminals.taken(id, Buffer.byteLength(data))
    },
    exit: () => {},
  })
  terminals.open("t1", tmpdir(), 80, 24)
  terminals.input("t1", "yes\r")
  await until(() => output.length > LIMIT)
  terminals.input("t1", "\x03")
  taking = true
  terminals.taken("t1", Buffer.byteLength(output))
  // `sed` shows each line once, so the count says that none was lost.
  terminals.input("t1", `seq 200000 | sed 's/$/;/'; echo "=$((40+2))="\r`)
  await until(() => output.includes("=42="))
  expect(output.split(";\r\n").length - 1).toBe(200000)
  terminals.closeAll()
})
