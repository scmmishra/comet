import { afterEach, describe, expect, test } from "bun:test"
import { encodePtyInput, PROTOCOL_FEATURES, TERMINAL_ANSWERS, TERMINAL_SNAPSHOT, type CommandInfo, type CoreMessage, TERMINAL_READ, type TabInfo, type TerminalHost } from "@comet/protocol"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { startWireWorld, type WireTestWorld } from "./harness"
import { snapshotFeature } from "./screen"

let world: WireTestWorld | undefined
afterEach(async () => { await world?.stop(); world = undefined })

type Client = Awaited<ReturnType<WireTestWorld["connect"]>>
const HOST: TerminalHost = { colors: { foreground: "#eeeeee", background: "#102030", palette: Array(16).fill("#000000") }, cell: { width: 14, height: 30 }, dark: true }
const ASK = `stty raw -echo\nsleep 1\nprintf '\\033]11;?\\007'\nIFS= read -r -d $'\\a' -t 3 reply\nstty sane\nprintf 'heard[%s]\\n' "\${reply#*;}"\n`
const BLANK = "\x1b[?1049l\x1b[H\x1b[2J\x1b[3J"
const CLEAR = /\x18\x1b\[(\d+)S\x1b\[\1A\x1b\[3J/g
const ENDED = "[Process exited with code 3]"
const NO_ANSWERS = PROTOCOL_FEATURES.filter((f) => f !== TERMINAL_ANSWERS)

const shown = (c: Client, id = "term-1") => c.ptyOutput.get(id) ?? ""
const count = (text: string, needle: string) => text.split(needle).length - 1
const type = (c: Client, text: string, id = "term-1") => c.sendBinary(encodePtyInput(id, text))
const commandsOf = (received: readonly CoreMessage[], project: string): readonly CommandInfo[] | undefined =>
  received.filter((m): m is Extract<CoreMessage, { type: "project"; part: "commands" }> => m.type === "project" && m.part === "commands" && m.project === project).at(-1)?.value

async function connect(features?: readonly string[]) {
  world ??= await startWireWorld()
  const c = await world.connect(features ? { features } : {})
  await c.waitFor(() => c.settings !== undefined, 5000, "greet")
  return c
}

async function roundTrip(c: Client) {
  const seen = c.received.filter((m) => m.type === "agents").length
  c.send({ type: "agents.get" })
  await c.waitFor(() => c.received.filter((m) => m.type === "agents").length > seen, 8000, "round trip")
}

async function save(c: Client, terminals: TabInfo["terminals"]) {
  const tab: TabInfo = { id: "t1", title: "New session", project: world!.repoDir, terminals, agent: "codex", model: "default", permissionMode: "default" }
  c.send({ type: "tabs.save", tabs: [tab], active: "t1" })
  await c.waitFor(() => c.recent.includes(world!.repoDir), 5000, "saved tab")
}

async function openShell(c: Client) {
  await save(c, [{ id: "term-1", title: "Terminal" }])
  c.send({ type: "terminal.open", id: "term-1", cols: 80, rows: 24 })
  await roundTrip(c)
}

async function open(c: Client, cols = 80, rows = 24, id = "term-1") {
  await c.waitFor(() => c.tabs.some((t) => t.id === "t1"), 8000, "the tab")
  c.send({ type: "terminal.open", id, cols, rows })
}

async function openAsking(c: Client) {
  const script = join(world!.repoDir, "ask.sh")
  writeFileSync(script, ASK)
  await openShell(c)
  type(c, `/bin/bash ${script}\r`)
}

describe("wire: the core answers what a terminal's program asks", () => {
  test("a shell that asks while no client is connected hears the colours the last client drew with", async () => {
    const first = await connect()
    first.send({ type: "terminal.host", ...HOST })
    await openAsking(first)
    first.close()
    await first.waitFor(() => first.closed, 5000, "closed")
    await Bun.sleep(2000)
    const later = await connect()
    await open(later)
    await later.waitFor(() => shown(later).includes("heard["), 8000, "the answer")
    expect(shown(later)).toContain("heard[rgb:1010/2020/3030]")
    expect(later.errors).toEqual([])
  }, 30_000)

  test("the core stays silent while a client that answers itself is connected", async () => {
    const older = await connect(NO_ANSWERS)
    older.send({ type: "terminal.host", ...HOST })
    await openAsking(older)
    await older.waitFor(() => shown(older).includes("heard["), 10_000, "the script ends")
    expect(shown(older)).toContain("heard[]")
  }, 30_000)

  test("a client that answers itself leaves alone the terminals it never opened", async () => {
    await connect(NO_ANSWERS)
    const client = await connect()
    client.send({ type: "terminal.host", ...HOST })
    await openAsking(client)
    await client.waitFor(() => shown(client).includes("heard["), 10_000, "the script ends")
    expect(shown(client)).toContain("heard[rgb:1010/2020/3030]")
  }, 30_000)

  test("the core answers again once the client that answers itself has gone", async () => {
    const older = await connect(NO_ANSWERS)
    const client = await connect()
    client.send({ type: "terminal.host", ...HOST })
    await openAsking(older)
    older.close()
    await older.waitFor(() => older.closed, 5000, "closed")
    client.send({ type: "terminal.open", id: "term-1", cols: 80, rows: 24 })
    await client.waitFor(() => shown(client).includes("heard["), 10_000, "the answer")
    expect(shown(client)).toContain("heard[rgb:1010/2020/3030]")
  }, 30_000)

  test("a program hears the colours of the last host a client sent", async () => {
    const client = await connect()
    client.send({ type: "terminal.host", ...HOST })
    await openAsking(client)
    await client.waitFor(() => shown(client).includes("heard[rgb"), 10_000, "the first answer")
    client.send({ type: "terminal.host", ...HOST, colors: { ...HOST.colors, background: "#405060" } })
    type(client, `/bin/bash ${join(world!.repoDir, "ask.sh")}\r`)
    await client.waitFor(() => shown(client).includes("heard[rgb:4040/5050/6060]"), 10_000, "the second answer")
    expect(shown(client)).toContain("heard[rgb:1010/2020/3030]")
  }, 30_000)

  test("refuses colours and a cell size in another shape", async () => {
    const client = await connect()
    client.send({ type: "terminal.host", ...HOST, cell: { width: 0, height: 30 } })
    await client.waitFor(() => client.errors.length > 0, 5000, "an error")
    expect(client.errors[0]!.message).toContain("cell size")
  }, 30_000)
})

describe("wire: a client opens a terminal from the core's screen", () => {
  test("a client reads snapshots only when it names the core's own Ghostty commit, and any other gets the bytes that draw the screen", async () => {
    const first = await connect()
    await openShell(first)
    type(first, "echo gate-$((40+2))\r")
    await first.waitFor(() => shown(first).includes("gate-42"), 8000, "the echo")

    const feature = snapshotFeature()
    for (const features of [[...PROTOCOL_FEATURES], [...PROTOCOL_FEATURES, TERMINAL_SNAPSHOT], [...PROTOCOL_FEATURES, feature.slice(0, -1)], [...PROTOCOL_FEATURES, `${feature}0`], [...PROTOCOL_FEATURES, `${TERMINAL_SNAPSHOT}:000000000000`]]) {
      const other = await connect(features)
      await open(other)
      await other.waitFor(() => shown(other).includes("gate-42"), 8000, `the screen for ${features.at(-1)}`)
      expect(shown(other).startsWith(BLANK)).toBe(true)
      other.close()
    }

    const reader = await connect()
    await open(reader)
    await reader.waitFor(() => shown(reader).includes("gate-42"), 8000, "the snapshot")
    expect(shown(reader).startsWith("\x1b")).toBe(false)
    expect(count(shown(reader), "gate-42")).toBe(1)
  }, 60_000)

  test("a Clear from one client reaches every client in its place, and a client that opens later starts from the cleared screen", async () => {
    const first = await connect()
    await openShell(first)
    const second = await connect()
    await open(second)
    await roundTrip(second)
    type(first, "printf 'old-%s\\n' $((1+1)) $((1+2))\r")
    for (const c of [first, second]) await c.waitFor(() => shown(c).includes("old-3"), 8000, "the old lines")

    first.send({ type: "terminal.clear", id: "term-1" })
    type(first, "echo after-$((40+2))\r")
    for (const c of [first, second]) {
      await c.waitFor(() => shown(c).includes("after-42"), 8000, "the line after the clear")
      const clears = [...shown(c).matchAll(CLEAR)]
      expect(clears).toHaveLength(1)
      expect(clears[0]!.index).toBeGreaterThan(shown(c).lastIndexOf("old-3"))
      expect(clears[0]!.index).toBeLessThan(shown(c).indexOf("after-42"))
    }
    expect([...shown(second).matchAll(CLEAR)][0]![0]).toBe([...shown(first).matchAll(CLEAR)][0]![0])

    const later = await connect()
    await open(later)
    await later.waitFor(() => shown(later).includes("after-42"), 8000, "the cleared screen")
    expect(shown(later)).not.toContain("old-2")
    expect(shown(later)).not.toContain("old-3")
  }, 60_000)

  test("a run's end reaches every client once, before its exit, and a client that opens the run later sees it once", async () => {
    const first = await connect()
    first.send({ type: "commands.save", project: world!.repoDir, name: "Ran", processes: [{ name: "ran", command: "printf 'ran-%s\\n' $((40+2)); exit 3" }], replacing: [] })
    const listed = await first.waitFor(() => commandsOf(first.received, world!.repoDir)?.[0], 8000, "the saved command")
    const id = listed.terminal
    await save(first, [{ id, title: "ran", command: true }])
    first.send({ type: "terminal.open", id, cols: 80, rows: 24 })
    const second = await connect()
    await open(second, 80, 24, id)
    await roundTrip(second)

    first.send({ type: "commands.run", project: world!.repoDir, ids: [listed.id] })
    for (const c of [first, second]) {
      await c.waitFor(() => c.received.some((m) => m.type === "terminal.exit" && m.id === id), 15_000, "the exit")
      expect(count(shown(c, id), ENDED)).toBe(1)
      expect(shown(c, id).indexOf("ran-42")).toBeLessThan(shown(c, id).indexOf(ENDED))
    }

    const later = await connect()
    await open(later, 80, 24, id)
    await later.waitFor(() => shown(later, id).includes(ENDED), 8000, "the run's screen")
    expect(count(shown(later, id), ENDED)).toBe(1)
    expect(shown(later, id)).toContain("ran-42")
    await roundTrip(first)
    expect(count(shown(first, id), ENDED)).toBe(1)
  }, 60_000)

  test("a client that opens a terminal at its own size gets the screen and the program at that size", async () => {
    const first = await connect()
    await openShell(first)
    type(first, "echo; printf 'w%.0s' $(seq 1 70); echo; echo wide-$((40+2))\r")
    await first.waitFor(() => shown(first).includes("wide-42"), 8000, "the wide line")

    const narrow = await connect()
    await open(narrow, 40, 12)
    await narrow.waitFor(() => shown(narrow).includes("wide-42"), 8000, "the snapshot")
    expect(shown(narrow)).toContain(`\n${"w".repeat(40)}\n${"w".repeat(30)}\nwide-42`)
    type(narrow, "stty size\r")
    await narrow.waitFor(() => shown(narrow).includes("\r\n12 40\r\n"), 8000, "the program's size")
  }, 60_000)
})

describe("wire: a client reads a terminal it never opened", () => {
  type Screen = Extract<CoreMessage, { type: "terminal.screen" }>
  const read = (c: Client, id: string, rev?: number) => c.request<Screen>({ type: "terminal.read", id, ...(rev === undefined ? {} : { rev }) })

  test("a command's output comes as lines, though no tab shows its terminal, and an unchanged one comes without them", async () => {
    const runner = await connect(), reader = await connect()
    expect(reader.welcome?.ok && reader.welcome.features).toContain(TERMINAL_READ)
    runner.send({ type: "commands.save", project: world!.repoDir, name: "Ran", processes: [{ name: "ran", command: "printf 'plain\\n\\033[1;31mran-%s\\033[0m\\n' $((40+2)); exit 3" }], replacing: [] })
    const listed = await runner.waitFor(() => commandsOf(runner.received, world!.repoDir)?.[0], 8000, "the saved command"), id = listed.terminal
    const never = await read(reader, id)
    expect(never).toMatchObject({ type: "terminal.screen", id, running: false, text: "" })

    runner.send({ type: "commands.run", project: world!.repoDir, ids: [listed.id] })
    await runner.waitFor(() => commandsOf(runner.received, world!.repoDir)?.[0]?.run.state === "failed", 15_000, "the command ends")
    const shot = await read(reader, id, never.rev)
    expect(shot.unchanged).toBeUndefined()
    expect(shot).toMatchObject({ id, cols: 120, rows: 30, running: false })
    expect(shot.text).toContain("plain\n\x1b[0;1;38;5;1mran-42\x1b[0m\n")
    expect(shot.text).toContain(ENDED)
    expect(await read(reader, id, shot.rev)).toEqual({ ...shot, unchanged: true, text: "", reqId: expect.any(String) })
    for (const c of [runner, reader]) expect(c.ptyOutput.size).toBe(0)
    expect(runner.received.some((m) => m.type === "terminal.screen")).toBe(false)
  }, 60_000)

  test("a shell another client has open keeps its size, and answers as it goes on", async () => {
    const owner = await connect(), reader = await connect()
    await openShell(owner)
    type(owner, "echo first-$((40+2))\r")
    await owner.waitFor(() => shown(owner).includes("first-42"), 8000, "the echo")
    const shot = await read(reader, "term-1")
    expect(shot).toMatchObject({ cols: 80, rows: 24, running: true })
    expect(shot.text).toContain("first-42")
    type(owner, "stty size\r")
    await owner.waitFor(() => shown(owner).includes("\r\n24 80\r\n"), 8000, "the program's size")
    const next = await read(reader, "term-1", shot.rev)
    expect(next.rev).not.toBe(shot.rev)
    expect(next.text).toContain("\n24 80")
    expect(reader.ptyOutput.size).toBe(0)
  }, 60_000)
})
