import { afterEach, describe, expect, test } from "bun:test"
import { encodePtyInput, PROTOCOL_FEATURES, TERMINAL_SNAPSHOT, type CommandInfo, type CoreMessage, type TabInfo } from "@comet/protocol"
import { startWireWorld, type WireTestWorld } from "./harness"
import { snapshotFeature } from "./screen"

let world: WireTestWorld | undefined

afterEach(async () => {
  await world?.stop()
  world = undefined
})

type Client = Awaited<ReturnType<WireTestWorld["connect"]>>

const BLANK = "\x1b[?1049l\x1b[H\x1b[2J\x1b[3J"
const CLEAR = /\x18\x1b\[(\d+)S\x1b\[\1A\x1b\[3J/g
const ENDED = "[Process exited with code 3]"
const occurrences = (text: string, needle: string) => text.split(needle).length - 1
const shown = (client: Client, id = "term-1") => client.ptyOutput.get(id) ?? ""

const tab = (terminals: TabInfo["terminals"]): TabInfo => ({ id: "t1", title: "New session", project: world!.repoDir, terminals, agent: "codex", model: "default", permissionMode: "default" })

async function connect(features?: readonly string[]) {
  const client = await world!.connect(features ? { features } : {})
  await client.waitFor(() => client.settings !== undefined, 5000, "greet")
  return client
}

// The core greets every other client with the tabs, and the one that saved them hears it in its recent folders.
async function save(client: Client, terminals: TabInfo["terminals"]) {
  client.send({ type: "tabs.save", tabs: [tab(terminals)], active: "t1" })
  await client.waitFor(() => client.recent.includes(world!.repoDir), 5000, "saved tab")
}

async function openShell(client: Client) {
  await save(client, [{ id: "term-1", title: "Terminal" }])
  client.send({ type: "terminal.open", id: "term-1", cols: 80, rows: 24 })
  await roundTrip(client)
}

async function open(client: Client, cols = 80, rows = 24, id = "term-1") {
  await client.waitFor(() => client.tabs.some((t) => t.id === "t1"), 8000, "the tab")
  client.send({ type: "terminal.open", id, cols, rows })
}

// Everything the core sent before this answer has reached the client.
async function roundTrip(client: Client) {
  const seen = client.received.filter((m) => m.type === "agents").length
  client.send({ type: "agents.get" })
  await client.waitFor(() => client.received.filter((m) => m.type === "agents").length > seen, 8000, "a round trip")
}

const type = (client: Client, text: string, id = "term-1") => client.sendBinary(encodePtyInput(id, text))

describe("wire: a client opens a terminal from the core's screen", () => {
  test("a client reads snapshots only when it names the core's own Ghostty commit, and any other gets the bytes that draw the screen", async () => {
    world = await startWireWorld()
    const first = await connect()
    await openShell(first)
    type(first, "echo gate-$((40+2))\r")
    await first.waitFor(() => shown(first).includes("gate-42"), 8000, "the echo")

    const feature = snapshotFeature()
    const others = [[...PROTOCOL_FEATURES], [...PROTOCOL_FEATURES, TERMINAL_SNAPSHOT], [...PROTOCOL_FEATURES, feature.slice(0, -1)], [...PROTOCOL_FEATURES, `${feature}0`], [...PROTOCOL_FEATURES, `${TERMINAL_SNAPSHOT}:000000000000`]]
    for (const features of others) {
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
    expect(occurrences(shown(reader), "gate-42")).toBe(1)
  }, 60_000)

  test("a Clear from one client reaches every client in its place, and a client that opens later starts from the cleared screen", async () => {
    world = await startWireWorld()
    const first = await connect()
    await openShell(first)
    const second = await connect()
    await open(second)
    await roundTrip(second)
    type(first, "printf 'old-%s\\n' $((1+1)) $((1+2))\r")
    for (const client of [first, second]) await client.waitFor(() => shown(client).includes("old-3"), 8000, "the old lines")

    first.send({ type: "terminal.clear", id: "term-1" })
    type(first, "echo after-$((40+2))\r")
    for (const client of [first, second]) {
      await client.waitFor(() => shown(client).includes("after-42"), 8000, "the line after the clear")
      const clears = [...shown(client).matchAll(CLEAR)]
      expect(clears).toHaveLength(1)
      expect(clears[0]!.index).toBeGreaterThan(shown(client).lastIndexOf("old-3"))
      expect(clears[0]!.index).toBeLessThan(shown(client).indexOf("after-42"))
    }
    expect([...shown(second).matchAll(CLEAR)][0]![0]).toBe([...shown(first).matchAll(CLEAR)][0]![0])

    const later = await connect()
    await open(later)
    await later.waitFor(() => shown(later).includes("after-42"), 8000, "the cleared screen")
    expect(shown(later)).not.toContain("old-2")
    expect(shown(later)).not.toContain("old-3")
  }, 60_000)

  test("a run's end reaches every client once, before its exit, and a client that opens the run later sees it once", async () => {
    world = await startWireWorld()
    const first = await connect()
    first.send({ type: "commands.save", project: world.repoDir, name: "Ran", processes: [{ name: "ran", command: "printf 'ran-%s\\n' $((40+2)); exit 3" }], replacing: [] })
    const listed = await first.waitFor(() => commandsOf(first.received, world!.repoDir)?.[0], 8000, "the saved command")
    const id = listed.terminal
    await save(first, [{ id, title: "ran", command: true }])
    first.send({ type: "terminal.open", id, cols: 80, rows: 24 })
    const second = await connect()
    await open(second, 80, 24, id)
    await roundTrip(second)

    first.send({ type: "commands.run", project: world.repoDir, ids: [listed.id] })
    for (const client of [first, second]) {
      await client.waitFor(() => client.received.some((m) => m.type === "terminal.exit" && m.id === id), 15_000, "the exit")
      expect(occurrences(shown(client, id), ENDED)).toBe(1)
      expect(shown(client, id).indexOf("ran-42")).toBeLessThan(shown(client, id).indexOf(ENDED))
    }

    const later = await connect()
    await open(later, 80, 24, id)
    await later.waitFor(() => shown(later, id).includes(ENDED), 8000, "the run's screen")
    expect(occurrences(shown(later, id), ENDED)).toBe(1)
    expect(shown(later, id)).toContain("ran-42")
    await roundTrip(first)
    expect(occurrences(shown(first, id), ENDED)).toBe(1)
  }, 60_000)

  test("a client that opens a terminal at its own size gets the screen and the program at that size", async () => {
    world = await startWireWorld()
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

function commandsOf(received: readonly CoreMessage[], project: string): readonly CommandInfo[] | undefined {
  const lists = received.filter((m): m is Extract<CoreMessage, { type: "project"; part: "commands" }> => m.type === "project" && m.part === "commands" && m.project === project)
  return lists.at(-1)?.value
}
