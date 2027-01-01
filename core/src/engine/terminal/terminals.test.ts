import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Exit, locale } from "./pty"
import { type Ended, type Replay, Terminals } from "./terminals"
import { readHost } from "./vt"
import { tempFolder, until } from "../../test-support"
import { snapshotText } from "../../../test/wire/screen"

// A view that reads snapshots, as the app does, and hands on the text each one holds.
const reading = (cols: number, rows: number, take: (text: string) => void): Replay => ({ snapshots: true, send: (data) => take(snapshotText(data, { cols, rows })!) })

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
  let shown = ""
  const replay = reading(90, 20, (text) => (shown = text))
  terminals.start("r1", run)
  await Bun.sleep(300)
  expect(seen).toEqual([])
  await until(() => {
    terminals.attach("r1", 90, 20, replay)
    return shown.includes("on-a-tty")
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
  terminals.attach("r1", 90, 20, replay)
  expect(shown).toContain("again")
  expect(shown).not.toContain("got hello")
  expect(exits.at(-1)).toMatchObject({ stopped: true })
  terminals.closeAll()
})

test("a run that cannot start says why in its terminal", () => {
  const seen: string[] = []
  const exits: Ended[] = []
  const terminals = new Terminals({ output: (_, data) => seen.push(new TextDecoder().decode(data)), exit: (_, ended) => exits.push(ended) })
  let shown = ""
  expect(terminals.start("r1", { command: [join(tmpdir(), "no-such-program")], cwd: tmpdir(), ended: () => {} })).toBe(false)
  terminals.attach("r1", 80, 24, reading(80, 24, (text) => (shown = text)))
  expect(shown).toContain("Comet could not start the command")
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
  terminals.open("t1", second, 80, 24, reading(80, 24, (text) => (replayed = text)))
  expect(replayed).toContain("before-42")
  expect(replayed).toContain("after-43")
  expect(broadcast).not.toContain("after-43")
  terminals.input("t1", 'echo "<$(pwd -P)>"\r')
  await until(() => broadcast.includes(`<${first}>`))
  terminals.closeAll()
})

test("a run that a view attaches to sends a snapshot of its screen only to that view", async () => {
  const seen: string[] = [], replayed: string[] = []
  const terminals = new Terminals({ output: (_, data) => seen.push(new TextDecoder().decode(data)), exit: () => {} })
  let ended = false
  terminals.start("r1", { command: ["/bin/sh", "-c", "echo ran-$((40+2))"], cwd: tmpdir(), ended: () => (ended = true) })
  await until(() => ended)
  terminals.attach("r1", 80, 24, reading(80, 24, (text) => replayed.push(text)))
  expect(replayed.join("")).toContain("ran-42")
  expect(seen).toEqual([])
  terminals.closeAll()
})

test("views that open mid-stream each start from a snapshot that holds every line the views got, and the stream goes on from there", async () => {
  const dec = new TextDecoder()
  const views: { snapshot: string; after: string }[] = []
  let opened = 0, ended = false
  const terminals = new Terminals({
    output: (_, data) => {
      const text = dec.decode(data)
      for (const view of views) view.after += text
      // Output that comes in while the last send waits is gathered, so a view that opens now finds some.
      if (opened++ < 12) setTimeout(() => terminals.attach("r1", 80, 24, reading(80, 24, (snapshot) => views.push({ snapshot, after: "" }))), 0)
    },
    exit: () => {},
  })
  terminals.attach("r1", 80, 24)
  const print = "i=0; while [ $i -lt 6000 ]; do i=$((i+1)); echo line-$i; done"
  terminals.start("r1", { command: ["/bin/sh", "-c", print], cwd: tmpdir(), ended: () => (ended = true) })
  await until(() => ended)
  expect(views.length).toBeGreaterThan(3)
  for (const view of views) {
    // The snapshot may end inside a line, which the stream then finishes.
    const lines = [...(view.snapshot + view.after).matchAll(/line-\d+/g)].map((match) => match[0])
    expect(lines).toEqual(Array.from({ length: 6000 }, (_, i) => `line-${i + 1}`))
  }
  terminals.closeAll()
})

test("every view takes a Clear in its place in the output, and a later view starts from the cleared screen", async () => {
  const dec = new TextDecoder()
  let output = "", ended = false, shown = ""
  const terminals = new Terminals({ output: (_, data) => (output += dec.decode(data)), exit: () => {} })
  terminals.attach("r1", 40, 5)
  terminals.start("r1", { command: ["/bin/sh", "-c", "printf 'old\\n$ \\033]0;'; sleep 0.5; printf 'named\\007new'"], cwd: tmpdir(), ended: () => (ended = true) })
  await until(() => output.includes("$ \x1b]0;"))
  terminals.clear("r1")
  await until(() => ended)
  expect(output).toContain("old\r\n$ \x1b]0;\x18\x1b[1S\x1b[1A\x1b[3J\x1b]0;named\x07new")
  terminals.attach("r1", 40, 5, reading(40, 5, (text) => (shown = text)))
  expect(shown).toBe("$ new\n[Process exited with code 0]")
  terminals.closeAll()
})

test("every view and every later snapshot shows how a run ended once, and a Clear after it keeps that line", async () => {
  const dec = new TextDecoder()
  let output = "", ended = false, shown = ""
  const terminals = new Terminals({ output: (_, data) => (output += dec.decode(data)), exit: () => {} })
  terminals.attach("r1", 40, 6)
  terminals.start("r1", { command: ["/bin/sh", "-c", "printf 'out-1\\nout-2\\n'; exit 3"], cwd: tmpdir(), ended: () => (ended = true) })
  await until(() => ended && output.includes("[Process exited with code 3]"))
  terminals.attach("r1", 40, 6, reading(40, 6, (text) => (shown = text)))
  expect(shown.match(/\[Process exited with code 3\]/g)).toHaveLength(1)
  expect(shown).toContain("out-2")
  terminals.clear("r1")
  terminals.attach("r1", 40, 6, reading(40, 6, (text) => (shown = text)))
  expect(shown).toBe("[Process exited with code 3]")
  let drawn = ""
  terminals.attach("r1", 40, 6, { snapshots: false, send: (data) => (drawn = dec.decode(data)) })
  expect(drawn.startsWith("\x1b[?1049l\x1b[H\x1b[2J\x1b[3J")).toBe(true)
  expect(drawn).toContain("[Process exited with code 3]")
  terminals.closeAll()
})

test("a shell that ends says how, and how to start another", async () => {
  let output = ""
  const exits: Exit[] = []
  const terminals = new Terminals({ output: (_, data) => (output += new TextDecoder().decode(data)), exit: (_, exit) => exits.push(exit) })
  terminals.open("t1", tmpdir(), 80, 24)
  terminals.input("t1", "exit 4\r")
  await until(() => exits.length === 1)
  expect(output).toContain("[Process exited with code 4]\x1b[0m\r\nPress Return to start a new shell.")
  expect(terminals.running("t1")).toBe(false)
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

test("a run hears the colours of the client's terminals, and its cursor where a Clear left it", async () => {
  const ask = `printf '1\\r\\n2\\r\\n$ '; sleep 1; stty raw -echo; printf '\\033]11;?\\007\\033[6n'; IFS= read -r -d R -t 2 reply; stty sane; printf '\\n[%s]' "$reply" | tr -d '\\033\\007'`
  let output = ""
  const terminals = new Terminals({ output: (_, data) => (output += new TextDecoder().decode(data)), exit: () => {} })
  terminals.setHost(readHost({ colors: { foreground: "#eeeeee", background: "#102030", palette: Array(16).fill("#000000") }, cell: { width: 14, height: 30 }, dark: true }))
  let ended = false
  terminals.start("r1", { command: ["/bin/bash", "-c", ask], cwd: tmpdir(), ended: () => (ended = true) })
  terminals.attach("r1", 20, 5)
  await until(() => output.includes("$ "))
  terminals.clear("r1")
  await until(() => ended, 5000)
  expect(output).toContain("[]11;rgb:1010/2020/3030[1;3]")
  terminals.closeAll()
})

test("a shell with no screen to answer from never starts, and the terminal opens later", async () => {
  let output = ""
  const terminals = new Terminals({ output: (_, data) => (output += new TextDecoder().decode(data)), exit: () => {} })
  expect(() => terminals.open("t1", tmpdir(), 0, 0)).toThrow("terminal screen")
  expect(terminals.running("t1")).toBe(false)
  terminals.open("t1", tmpdir(), 80, 24)
  terminals.input("t1", "echo comet-$((40+2))\r")
  await until(() => output.includes("comet-42"))
  terminals.closeAll()
})

test("a read shows the last lines of a run nobody watches, and leaves it unwatched, at its size", async () => {
  const seen: unknown[] = [], go = join(tempFolder("read"), "go")
  const terminals = new Terminals({ output: (_, data) => seen.push(data), exit: (_, ended) => seen.push(ended) })
  expect(terminals.read("r1")).toEqual({ rev: 0, cols: 120, rows: 30, running: false, text: "" })
  let ended = false
  const print = `seq 1 2000; printf '\\033[31mred\\033[0m\\n'; until [ -e ${go} ]; do sleep 0.05; done; head -c 600000 /dev/zero | tr '\\0' a; echo; stty size`
  terminals.start("r1", { command: ["/bin/sh", "-c", print], cwd: tmpdir(), ended: () => (ended = true) })
  await until(() => terminals.read("r1").text.includes("red"))
  const { text, ...read } = terminals.read("r1")
  expect(read).toMatchObject({ cols: 120, rows: 30, running: true })
  expect(text).toEndWith("1999\n2000\n\x1b[0;38;5;1mred\x1b[0m")
  expect(text.split("\n").length).toBeGreaterThan(400)
  expect(text.split("\n").length).toBeLessThanOrEqual(500)
  await Bun.write(go, "")
  // With a flow of its own, the run would stop after 256 KB that nobody takes.
  await until(() => ended, 10_000)
  expect(terminals.read("r1")).toMatchObject({ running: false, text: expect.stringContaining("\n30 120\n") })
  expect(seen).toEqual([])
  terminals.closeAll()
})

test("a read lets no program go on that waits for the view that watches it, and keeps the view's size", async () => {
  const dec = new TextDecoder(), go = join(tempFolder("stopped"), "go")
  let output = "", ended = false
  const terminals = new Terminals({ output: (_, data) => (output += dec.decode(data)), exit: () => {} })
  terminals.attach("r1", 80, 24)
  const print = `head -c 300000 /dev/zero | tr '\\0' a; echo; until [ -e ${go} ]; do sleep 0.05; done; stty size`
  terminals.start("r1", { command: ["/bin/sh", "-c", print], cwd: tmpdir(), ended: () => (ended = true) })
  await until(() => output.length > 256 * 1024)
  // The core finds the tty to stop with `ps`.
  await Bun.sleep(1000)
  await Bun.write(go, "")
  for (let i = 0; i < 20; i++) { expect(terminals.read("r1")).toMatchObject({ cols: 80, rows: 24, running: true }); await Bun.sleep(25) }
  expect(output).not.toContain("24 80")
  terminals.taken("r1", output.length)
  await until(() => ended)
  expect(terminals.read("r1").text).toContain("\n24 80\n")
  terminals.closeAll()
})

test("a read with the last rev answers unchanged until the screen may differ, also once another terminal takes the id", async () => {
  const terminals = new Terminals({ output: () => {}, exit: () => {} })
  expect(terminals.read("r1", 0)).toMatchObject({ rev: 0, unchanged: true, text: "" })
  const revs = new Set<number>([0])
  const changed = (what: string) => {
    const { rev, unchanged } = terminals.read("r1", [...revs].at(-1))
    expect(unchanged, what).toBeUndefined()
    expect(revs.has(rev), what).toBe(false)
    revs.add(rev)
    expect(terminals.read("r1", rev), what).toMatchObject({ rev, unchanged: true, text: "" })
  }
  let ends = 0
  const run = (command: string) => terminals.start("r1", { command: ["/bin/sh", "-c", command], cwd: tmpdir(), ended: () => ends++ })
  run("read line; read line")
  changed("a start")
  terminals.input("r1", "typed\r")
  await until(() => terminals.read("r1").text.includes("typed"))
  await Bun.sleep(100)
  changed("output")
  terminals.resize("r1", 90, 20)
  changed("a resize")
  terminals.clear("r1")
  changed("a clear")
  terminals.input("r1", "\r")
  await until(() => ends === 1)
  changed("an end")
  terminals.forget("r1")
  for (let i = 0; i < 20; i++) { run("exit"); changed("a new terminal"); terminals.forget("r1") }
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

test("stop escalates a run that ignores SIGTERM to SIGKILL", async () => {
  const seen: string[] = []
  let ended: Ended | undefined
  const terminals = new Terminals({ output: (_, data) => seen.push(new TextDecoder().decode(data)), exit: () => {} })
  terminals.attach("r1", 80, 24)
  terminals.start("r1", {
    command: ["/bin/sh", "-c", "trap '' TERM; echo ready; exec sleep 60"],
    cwd: tmpdir(),
    ended: (e) => (ended = e),
  })
  await until(() => seen.join("").includes("ready"))
  terminals.stop("r1")
  await until(() => ended !== undefined, 5_000)
  expect(ended).toMatchObject({ stopped: true })
  terminals.closeAll()
}, 10_000)

test("starting a new run while the previous one is stopping kills the old process", async () => {
  const seen: string[] = []
  const terminals = new Terminals({ output: (_, data) => seen.push(new TextDecoder().decode(data)), exit: () => {} })
  terminals.attach("r1", 80, 24)
  terminals.start("r1", {
    command: ["/bin/sh", "-c", "trap '' TERM; echo old-pid=$$; exec sleep 60"],
    cwd: tmpdir(),
    ended: () => {},
  })
  await until(() => /old-pid=\d+/.test(seen.join("")))
  const oldPid = Number(/old-pid=(\d+)/.exec(seen.join(""))![1])
  terminals.stop("r1")
  terminals.start("r1", {
    command: ["/bin/sh", "-c", "echo new-run"],
    cwd: tmpdir(),
    ended: () => {},
  })
  await until(() => seen.join("").includes("new-run"))
  await until(() => {
    try { process.kill(oldPid, 0); return false } catch { return true }
  }, 5_000)
  terminals.closeAll()
}, 10_000)

test("retain kills a shell that ignores SIGHUP and SIGTERM", async () => {
  let output = ""
  const dec = new TextDecoder()
  const terminals = new Terminals({ output: (_, data) => (output += dec.decode(data, { stream: true })), exit: () => {} })
  terminals.open("t1", tmpdir(), 80, 24)
  terminals.input("t1", "trap '' HUP TERM; echo pid=$$\r")
  await until(() => /pid=\d+/.test(output))
  const pid = Number(/pid=(\d+)/.exec(output)![1])
  terminals.retain(new Set())
  await until(() => {
    try { process.kill(pid, 0); return false } catch { return true }
  }, 5_000)
}, 10_000)
})
