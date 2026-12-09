import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { type Exit, locale, Terminals } from "./terminals"
import { tempFolder, until } from "../../test-support"

const first = realpathSync(tempFolder("first"))
const second = realpathSync(tempFolder("second"))

describe.skipIf(process.platform !== "darwin")("macOS PTY terminals", () => {
test("runs a shell on a PTY, and takes input", async () => {
  let output = ""
  const dec = new TextDecoder()
  let exited = false
  const terminals = new Terminals({ output: (_, data) => (output += dec.decode(data, { stream: true })), exit: () => (exited = true) })
  terminals.open("t1", tmpdir(), 80, 24)
  terminals.input("t1", "echo comet-$((40+2))\r")
  await until(() => output.includes("comet-42"))
  expect(output).toContain("comet-42")

  terminals.input("t1", "exit\r")
  await until(() => exited)
  expect(exited).toBe(true)
  // The app may still type into a terminal whose shell ended, or size it.
  terminals.input("t1", "echo late\r")
  terminals.resize("t1", 100, 30)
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
  await until(() => exited.includes("kept"))
  expect(exited).toEqual(["dropped", "kept"])
})

test("opening a running terminal again keeps its shell", async () => {
  let output = ""
  const dec = new TextDecoder()
  const terminals = new Terminals({ output: (_, data) => (output += dec.decode(data, { stream: true })), exit: () => {} })
  terminals.open("t1", first, 80, 24)
  terminals.open("t1", second, 80, 24)
  terminals.input("t1", 'echo "<$(pwd -P)>"\r')
  await until(() => output.includes(`<${first}>`))
  expect(output).not.toContain(`<${second}>`)
  terminals.closeAll()
})

test("a dropped shell that ends late leaves the new terminal under its id running", async () => {
  let output = ""
  const dec = new TextDecoder()
  const exited: string[] = []
  const terminals = new Terminals({ output: (_, data) => (output += dec.decode(data, { stream: true })), exit: (id) => exited.push(id) })
  terminals.open("t1", tmpdir(), 80, 24)
  terminals.retain(new Set())
  terminals.open("t1", tmpdir(), 80, 24)
  await until(() => exited.length === 1)
  terminals.input("t1", "echo comet-$((40+2))\r")
  await until(() => output.includes("comet-42"))
  terminals.closeAll()
})

test("resizes a terminal, and leaves out a size of 0, which a hidden terminal measures", async () => {
  let output = ""
  const dec = new TextDecoder()
  const terminals = new Terminals({ output: (_, data) => (output += dec.decode(data, { stream: true })), exit: () => {} })
  terminals.open("t1", tmpdir(), 80, 24)
  terminals.resize("t1", 0, 40)
  terminals.resize("t1", 120, 0)
  terminals.resize("t1", 100, 30)
  terminals.input("t1", "stty size\r")
  await until(() => output.includes("30 100"))
  terminals.closeAll()
})

test("a shell's exit comes after all it printed, with its code", async () => {
  for (const [command, code, killed] of [["exit 3", 3, false], ["exit", 0, false], ["kill -9 $$", 137, true]] as const) {
    let output = ""
    const dec = new TextDecoder()
    let ended: (Exit & { after: string }) | undefined
    const terminals = new Terminals({
      output: (_, data) => (output += dec.decode(data, { stream: true })),
      exit: (_, exit) => {
        output += dec.decode()
        ended = { ...exit, after: output }
      },
    })
    terminals.open("t1", tmpdir(), 80, 24)
    // One write, enough to come in many reads, each of whose ends falls in some character.
    terminals.input("t1", `printf '日本語%.0s' {1..2000}; echo "=$((40+2))="; ${command}\r`)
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

test("a shell gets the region System Settings has", () => {
  const region = Bun.spawnSync(["/usr/bin/defaults", "read", "-g", "AppleLocale"]).stdout.toString()
  expect(locale({})).toEqual(locale({}, () => region))
})
})
