import { describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { LIMIT, TerminalFlow } from "./terminal-flow"
import { type Ended, Terminals } from "./terminals"
import { until } from "../../test-support"

describe.skipIf(process.platform !== "darwin")("macOS tcflow terminal flow control", () => {
test("stops a terminal the app falls behind on, and starts it once the app caught up", () => {
  const heard: string[] = []
  const flow = new TerminalFlow({ stop: () => heard.push("stop"), start: () => heard.push("start") })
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

test("a released flow starts its terminal and counts from nothing", () => {
  const heard: string[] = []
  const flow = new TerminalFlow({ stop: () => heard.push("stop"), start: () => heard.push("start") })
  flow.release()
  expect(heard).toEqual([])
  flow.came("x".repeat(LIMIT + 1))
  flow.release()
  expect(heard).toEqual(["stop", "start"])
  flow.came("x".repeat(LIMIT))
  expect(heard).toEqual(["stop", "start"])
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

const stalled = async (count: () => number) => {
  let seen = -1
  let still = 0
  await until(() => {
    still = count() > LIMIT && count() === seen ? still + 1 : 0
    seen = count()
    return still >= 10
  })
}

for (const [how, leave] of [["no tab lists it", (t: Terminals) => t.retain(new Set())], ["the app goes", (t: Terminals) => t.unwatchAll()]] as const) {
  test(`a watched run waits for the app to take its output, and runs on once ${how}`, async () => {
    let byteCount = 0
    let ended: Ended | undefined
    const terminals = new Terminals({ output: (_, data) => (byteCount += data.byteLength), exit: () => {} })
    terminals.attach("r1", 80, 24)
    terminals.start("r1", { command: ["/bin/sh", "-c", "yes | head -c 4000000"], cwd: tmpdir(), ended: (e) => (ended = e) })
    await stalled(() => byteCount)
    expect(ended).toBeUndefined()
    terminals.taken("r1", byteCount)
    const taken = byteCount
    await until(() => byteCount > taken)
    leave(terminals)
    await until(() => ended !== undefined)
    expect(ended).toEqual({ code: 0, killed: false })
    terminals.closeAll()
  })
}

test("a stopped run that prints as it stops still ends, though the app took nothing", async () => {
  let byteCount = 0
  let ended: Ended | undefined
  const terminals = new Terminals({ output: (_, data) => (byteCount += data.byteLength), exit: () => {} })
  terminals.attach("r1", 80, 24)
  terminals.start("r1", { command: ["/bin/sh", "-c", `trap 'head -c 1000000 /dev/zero | tr "\\0" a; exit 0' TERM; yes`], cwd: tmpdir(), ended: (e) => (ended = e) })
  await stalled(() => byteCount)
  terminals.stop("r1")
  await until(() => ended !== undefined)
  expect(ended).toMatchObject({ stopped: true })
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
  terminals.input("t1", `seq 200000 | sed 's/$/;/'; echo "=$((40+2))="\r`)
  await until(() => output.includes("=42="))
  expect(output.replaceAll("\r", "").split(";\n").length - 1).toBe(200000)
  terminals.closeAll()
})
})
