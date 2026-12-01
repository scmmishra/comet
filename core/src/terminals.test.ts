import { expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { type Exit, locale, Terminals } from "./terminals"
import { until } from "./test-support"

test("runs a shell on a PTY, and takes input", async () => {
  let output = ""
  let exited = false
  const terminals = new Terminals({ output: (_, data) => (output += data), exit: () => (exited = true) })
  terminals.open("t1", tmpdir(), 80, 24)
  terminals.input("t1", "echo comet-$((40+2))\r")
  await until(() => output.includes("comet-42"))
  expect(output).toContain("comet-42")

  terminals.input("t1", "exit\r")
  await until(() => exited)
  expect(exited).toBe(true)
  terminals.closeAll()
})

test("retain closes the terminals it is not given", async () => {
  const exited: string[] = []
  const terminals = new Terminals({ output: () => {}, exit: (id) => exited.push(id) })
  terminals.open("kept", tmpdir(), 80, 24)
  terminals.open("dropped", tmpdir(), 80, 24)
  terminals.retain(new Set(["kept"]))
  await until(() => exited.includes("dropped"))
  expect(exited).toEqual(["dropped"])
  terminals.closeAll()
})

test("a shell's exit comes after all it printed, with its code", async () => {
  for (const [command, code, killed] of [["exit 3", 3, false], ["exit", 0, false], ["kill -9 $$", 137, true]] as const) {
    let output = ""
    let ended: (Exit & { after: string }) | undefined
    const terminals = new Terminals({ output: (_, data) => (output += data), exit: (_, exit) => (ended = { ...exit, after: output }) })
    terminals.open("t1", tmpdir(), 80, 24)
    // Enough to come in many reads, each of whose ends falls in some character.
    terminals.input("t1", `for i in {1..2000}; do printf '日本語'; done; echo "=$((40+2))="; ${command}\r`)
    await until(() => ended !== undefined)
    expect(ended).toEqual({ code, killed, after: output })
    expect(output).toContain("日本語".repeat(20))
    expect(output).not.toContain("\ufffd")
    expect(output).toContain("=42=")
  }
})

test("a shell gets the region's locale only when nothing sets one", () => {
  const inRegion = (region: string) => locale({}, () => region)
  expect(inRegion("en_US\n")).toEqual({ LANG: "en_US.UTF-8" })
  expect(inRegion("zh-Hans_CN@rg=uszzzz\n")).toEqual({ LANG: "zh_CN.UTF-8" })
  expect(inRegion("en_FI\n")).toEqual({ LC_CTYPE: "UTF-8" })
  expect(inRegion("")).toEqual({ LC_CTYPE: "UTF-8" })
  for (const name of ["LANG", "LC_ALL", "LC_CTYPE"]) expect(locale({ [name]: "de_DE.UTF-8" }, () => "en_US")).toEqual({})
})
