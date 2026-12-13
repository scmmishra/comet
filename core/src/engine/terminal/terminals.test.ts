import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Exit, locale } from "./pty"
import { TerminalAnswers } from "./terminal-answers"
import { type Ended, Terminals } from "./terminals"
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
    terminals.input("t1", `printf '日本語%.0s' {1..2000}; echo "=$((40+2))="; ${command}\r`)
    await until(() => ended !== undefined)
    expect(ended).toEqual({ code, killed, after: output })
    expect(output).toContain("日本語".repeat(20))
    expect(output).not.toContain("\ufffd")
    expect(output).toContain("=42=")
  }
})

test("a shell that could not start opens once its folder is back", async () => {
  let output = ""
  const terminals = new Terminals({ output: (_, data) => (output += new TextDecoder().decode(data)), exit: () => {} })
  const folder = join(tempFolder("gone"), "later")
  expect(() => terminals.open("t1", folder, 80, 24)).toThrow()
  mkdirSync(folder)
  terminals.open("t1", folder, 80, 24)
  terminals.input("t1", "echo back-$((40+2))\r")
  await until(() => output.includes("back-42"))
  terminals.closeAll()
})

test("a run keeps what it printed for a view that opens later, takes keys, and tells the view how it ended", async () => {
  const seen: string[] = []
  const exits: Ended[] = []
  const endings: Ended[] = []
  const dec = new TextDecoder()
  const terminals = new Terminals({ output: (_, data) => seen.push(dec.decode(data)), exit: (_, ended) => exits.push(ended) })
  const run = { command: ["/bin/sh", "-c", `[ -t 0 ] && echo on-a-tty; read line; echo "got $line"; exit 4`], cwd: tmpdir(), ended: (e: Ended) => endings.push(e) }
  terminals.start("r1", run)
  await Bun.sleep(300)
  expect(seen).toEqual([])
  await until(() => {
    seen.length = 0
    terminals.attach("r1", 90, 20)
    return seen.join("").includes("on-a-tty")
  })
  terminals.input("r1", "hello\r")
  await until(() => endings.length === 1)
  expect(seen.join("")).toContain("got hello")
  expect(endings).toEqual([{ code: 4, killed: false }])
  expect(exits).toEqual([{ code: 4, killed: false }])
  expect(terminals.running("r1")).toBe(false)

  seen.length = 0
  terminals.start("r1", { ...run, command: ["/bin/sh", "-c", "echo again; sleep 30"] })
  await until(() => seen.join("").includes("again"))
  expect(seen[0]).toBe("\x1bc")
  terminals.retain(new Set())
  seen.length = 0
  terminals.stop("r1")
  await until(() => endings.length === 2)
  expect(seen).toEqual([])
  expect(endings[1]).toMatchObject({ stopped: true })
  terminals.attach("r1", 90, 20)
  expect(seen.join("")).toContain("again")
  expect(seen.join("")).not.toContain("got hello")
  expect(exits.at(-1)).toMatchObject({ stopped: true })
  terminals.closeAll()
})

test("a run that cannot start says why in its terminal", () => {
  const seen: string[] = []
  const exits: Ended[] = []
  const terminals = new Terminals({ output: (_, data) => seen.push(new TextDecoder().decode(data)), exit: (_, ended) => exits.push(ended) })
  expect(terminals.start("r1", { command: [join(tmpdir(), "no-such-program")], cwd: tmpdir(), ended: () => {} })).toBe(false)
  terminals.attach("r1", 80, 24)
  expect(seen.join("")).toContain("Comet could not start the command")
  expect(exits).toEqual([{ code: 127, killed: false }])
})

test("forgetting a run ends it and drops what it kept", async () => {
  const seen: string[] = []
  const terminals = new Terminals({ output: (_, data) => seen.push(new TextDecoder().decode(data)), exit: () => {} })
  let ended = false
  terminals.start("r1", { command: ["/bin/sh", "-c", "echo $$; sleep 30"], cwd: tmpdir(), ended: () => (ended = true) })
  terminals.attach("r1", 80, 24)
  await until(() => /\d+/.test(seen.join("")))
  const pid = Number(/\d+/.exec(seen.join(""))![0])
  terminals.forget("r1")
  await until(() => { try { process.kill(pid, 0); return false } catch { return true } })
  expect(ended).toBe(false)
  seen.length = 0
  terminals.attach("r1", 80, 24)
  expect(seen).toEqual([])
})

test("a shell keeps printing with no client, and opening it again replays only to the opener", async () => {
  const dec = new TextDecoder()
  let broadcast = ""
  const terminals = new Terminals({ output: (_, data) => (broadcast += dec.decode(data, { stream: true })), exit: () => {} })
  terminals.open("t1", first, 80, 24)
  terminals.input("t1", "echo before-$((40+2))\r")
  await until(() => broadcast.includes("before-42"))
  terminals.unwatchAll()
  const done = join(first, "printed")
  terminals.input("t1", `head -c 600000 /dev/zero | tr '\\0' a; echo; echo after-$((40+3)); touch ${done}\r`)
  await until(() => existsSync(done))
  await Bun.sleep(100)
  let replayed = ""
  terminals.open("t1", second, 80, 24, (data) => (replayed += dec.decode(data)))
  expect(replayed).toContain("after-43")
  terminals.taken("t1", new TextEncoder().encode(replayed).byteLength)
  expect(broadcast).not.toContain("after-43")
  expect(replayed).not.toContain("before-42")
  expect(new TextEncoder().encode(replayed).byteLength).toBeLessThanOrEqual(256 * 1024 + 64 * 1024)
  expect(replayed.length).toBeGreaterThan(128 * 1024)
  terminals.input("t1", 'echo "<$(pwd -P)>"\r')
  await until(() => broadcast.includes(`<${first}>`))
  terminals.closeAll()
})

test("opening a shell again with no replay sends its kept output to every view", async () => {
  const dec = new TextDecoder()
  let output = ""
  const terminals = new Terminals({ output: (_, data) => (output += dec.decode(data, { stream: true })), exit: () => {} })
  terminals.open("t1", first, 80, 24)
  terminals.input("t1", "echo kept-$((40+2))\r")
  await until(() => output.includes("kept-42"))
  output = ""
  terminals.open("t1", first, 80, 24)
  expect(output).toContain("kept-42")
  terminals.closeAll()
})

test("a run that a view attaches to with a replay sends what it kept only to that view", async () => {
  const seen: string[] = [], replayed: string[] = []
  const terminals = new Terminals({ output: (_, data) => seen.push(new TextDecoder().decode(data)), exit: () => {} })
  let ended = false
  terminals.start("r1", { command: ["/bin/sh", "-c", "echo ran-$((40+2))"], cwd: tmpdir(), ended: () => (ended = true) })
  await until(() => ended)
  terminals.attach("r1", 80, 24, (data) => replayed.push(new TextDecoder().decode(data)))
  expect(replayed.join("")).toContain("ran-42")
  expect(seen).toEqual([])
  terminals.closeAll()
})

test("a view that opens while output gathers gets the earlier bytes as replay, and every view gets the gathered tail once", async () => {
  const dec = new TextDecoder(), enc = new TextEncoder()
  let broadcast = "", replayed = ""
  const terminals = new Terminals({ output: (_, data) => (broadcast += dec.decode(data)), exit: () => {} })
  terminals.attach("r1", 80, 24)
  const inner = terminals as unknown as { sessions: Map<string, unknown>; write(session: unknown, bytes: Uint8Array): void }
  const session = inner.sessions.get("r1")
  inner.write(session, enc.encode("one|"))
  inner.write(session, enc.encode("two|"))
  inner.write(session, enc.encode("three|"))
  expect(broadcast).toBe("one|")
  terminals.attach("r1", 80, 24, (data) => (replayed += dec.decode(data)))
  expect(replayed).toBe("one|")
  await until(() => broadcast === "one|two|three|")
  expect(broadcast).toBe("one|two|three|")
  expect(replayed + broadcast.slice("one|".length)).toBe("one|two|three|")
  terminals.closeAll()
})

test("the core answers a run that asks where its cursor is while no view watches it, unless a client answers itself", async () => {
  const ask = `stty raw -echo; printf 'x\\r\\nab\\033[6n'; IFS= read -r -d R -t 2 reply; stty sane; [ "$reply" = "$(printf '\\033[2;3')" ] && exit 0; exit 3`
  for (const [answering, code] of [[true, 0], [false, 3]] as const) {
    const ended: Ended[] = []
    const terminals = new Terminals({ output: () => {}, exit: () => {} }, { answering: () => answering })
    terminals.start("r1", { command: ["/bin/bash", "-c", ask], cwd: tmpdir(), ended: (e) => ended.push(e) })
    await until(() => ended.length === 1, 5000)
    expect(ended[0]!.code).toBe(code)
    terminals.closeAll()
  }
})

test("a view that opens after a Clear replays the Clear where it happened", async () => {
  const terminals = new Terminals({ output: () => {}, exit: () => {} })
  terminals.start("r1", { command: ["/bin/sh", "-c", "printf '1\\r\\n2\\r\\n$ '; sleep 5"], cwd: tmpdir(), ended: () => {} })
  terminals.resize("r1", 20, 5)
  const replayed = () => {
    let data: Uint8Array = new Uint8Array()
    terminals.attach("r1", 20, 5, (bytes) => (data = bytes))
    return data
  }
  await until(() => new TextDecoder().decode(replayed()).includes("$ "))
  terminals.clear("r1")
  await Bun.sleep(50)
  const answers: string[] = []
  const screen = new TerminalAnswers({ cols: 20, rows: 5 }, () => undefined, (answer) => answers.push(answer))
  screen.write(replayed())
  screen.write(new TextEncoder().encode("\x1b[6n"))
  await until(() => answers.length > 0)
  expect(answers).toEqual(["\x1b[1;3R"])
  terminals.closeAll()
})

test("a view that opens after a Clear while output gathers gets each byte once, and the whole Clear", async () => {
  const dec = new TextDecoder(), enc = new TextEncoder()
  let broadcast = "", replayed = ""
  const terminals = new Terminals({ output: (_, data) => (broadcast += dec.decode(data)), exit: () => {} })
  terminals.start("r1", { command: ["/bin/sh", "-c", "sleep 5"], cwd: tmpdir(), ended: () => {} })
  terminals.attach("r1", 80, 24)
  const inner = terminals as unknown as { sessions: Map<string, { kept: Uint8Array[] }>; write(session: unknown, bytes: Uint8Array): void }
  const session = inner.sessions.get("r1")!
  inner.write(session, enc.encode("one|"))
  inner.write(session, enc.encode("two|"))
  terminals.clear("r1")
  while (!session.kept.some((bytes) => dec.decode(bytes) === "\x1b[3J")) await Bun.sleep(0)
  terminals.attach("r1", 80, 24, (data) => (replayed += dec.decode(data)))
  await Bun.sleep(20)
  expect(replayed).toBe("one|two|\x1b[3J")
  expect(broadcast).toBe("one|two|")
  terminals.closeAll()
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
