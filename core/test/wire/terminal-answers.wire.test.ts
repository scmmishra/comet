import { afterEach, describe, expect, test } from "bun:test"
import { encodePtyInput, PROTOCOL_FEATURES, TERMINAL_ANSWERS, type TabInfo, type TerminalHost } from "@comet/protocol"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { startWireWorld, type WireTestWorld } from "./harness"

let world: WireTestWorld | undefined

afterEach(async () => {
  await world?.stop()
  world = undefined
})

const HOST: TerminalHost = { colors: { foreground: "#eeeeee", background: "#102030", palette: Array(16).fill("#000000") }, cell: { width: 14, height: 30 }, dark: true }
const ASK = `stty raw -echo
sleep 1
printf '\\033]11;?\\007'
IFS= read -r -d $'\\a' -t 3 reply
stty sane
printf 'heard[%s]\\n' "\${reply#*;}"
`

async function openAsking(client: Awaited<ReturnType<WireTestWorld["connect"]>>) {
  const script = join(world!.repoDir, "ask.sh")
  writeFileSync(script, ASK)
  const tab: TabInfo = { id: "t1", title: "New session", project: world!.repoDir, terminals: [{ id: "term-1", title: "Terminal" }], agent: "codex", model: "default", permissionMode: "default" }
  client.send({ type: "tabs.save", tabs: [tab], active: "t1" })
  await client.waitFor(() => client.recent.includes(world!.repoDir), 5000, "saved tab")
  client.send({ type: "terminal.open", id: "term-1", cols: 80, rows: 24 })
  await Bun.sleep(100)
  client.sendBinary(encodePtyInput("term-1", `/bin/bash ${script}\r`))
}

describe("wire: the core answers what a terminal's program asks", () => {
  test("a shell that asks while no client is connected hears the colours the last client drew with", async () => {
    world = await startWireWorld()
    const first = await world.connect()
    await first.waitFor(() => first.settings !== undefined, 5000, "greet")
    first.send({ type: "terminal.host", ...HOST })
    await openAsking(first)
    first.close()
    await first.waitFor(() => first.closed, 5000, "closed")

    await Bun.sleep(2000)
    const later = await world.connect()
    await later.waitFor(() => later.tabs.some((t) => t.id === "t1"), 8000, "tab")
    later.send({ type: "terminal.open", id: "term-1", cols: 80, rows: 24 })
    await later.waitFor(() => (later.ptyOutput.get("term-1") ?? "").includes("heard["), 8000, "the answer")
    expect(later.ptyOutput.get("term-1")).toContain("heard[rgb:1010/2020/3030]")
    expect(later.errors).toEqual([])
  }, 30_000)

  test("the core stays silent while a client that answers itself is connected", async () => {
    world = await startWireWorld()
    const older = await world.connect({ features: PROTOCOL_FEATURES.filter((f) => f !== TERMINAL_ANSWERS) })
    await older.waitFor(() => older.settings !== undefined, 5000, "greet")
    older.send({ type: "terminal.host", ...HOST })
    await openAsking(older)
    await older.waitFor(() => (older.ptyOutput.get("term-1") ?? "").includes("heard["), 10_000, "the script ends")
    expect(older.ptyOutput.get("term-1")).toContain("heard[]")
  }, 30_000)

  test("a client that answers itself leaves alone the terminals it never opened", async () => {
    world = await startWireWorld()
    const older = await world.connect({ features: PROTOCOL_FEATURES.filter((f) => f !== TERMINAL_ANSWERS) })
    await older.waitFor(() => older.settings !== undefined, 5000, "greet")
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "greet")
    client.send({ type: "terminal.host", ...HOST })
    await openAsking(client)
    await client.waitFor(() => (client.ptyOutput.get("term-1") ?? "").includes("heard["), 10_000, "the script ends")
    expect(client.ptyOutput.get("term-1")).toContain("heard[rgb:1010/2020/3030]")
  }, 30_000)

  test("the core answers again once the client that answers itself has gone", async () => {
    world = await startWireWorld()
    const older = await world.connect({ features: PROTOCOL_FEATURES.filter((f) => f !== TERMINAL_ANSWERS) })
    await older.waitFor(() => older.settings !== undefined, 5000, "greet")
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "greet")
    client.send({ type: "terminal.host", ...HOST })
    await openAsking(older)
    older.close()
    await older.waitFor(() => older.closed, 5000, "closed")
    client.send({ type: "terminal.open", id: "term-1", cols: 80, rows: 24 })
    await client.waitFor(() => (client.ptyOutput.get("term-1") ?? "").includes("heard["), 10_000, "the answer")
    expect(client.ptyOutput.get("term-1")).toContain("heard[rgb:1010/2020/3030]")
  }, 30_000)

  test("a program hears the colours of the last host a client sent", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "greet")
    client.send({ type: "terminal.host", ...HOST })
    await openAsking(client)
    await client.waitFor(() => (client.ptyOutput.get("term-1") ?? "").includes("heard[rgb"), 10_000, "the first answer")
    client.send({ type: "terminal.host", ...HOST, colors: { ...HOST.colors, background: "#405060" } })
    client.sendBinary(encodePtyInput("term-1", `/bin/bash ${join(world.repoDir, "ask.sh")}\r`))
    await client.waitFor(() => (client.ptyOutput.get("term-1") ?? "").includes("heard[rgb:4040/5050/6060]"), 10_000, "the second answer")
    expect(client.ptyOutput.get("term-1")).toContain("heard[rgb:1010/2020/3030]")
  }, 30_000)

  test("refuses colours and a cell size in another shape", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "greet")
    client.send({ type: "terminal.host", ...HOST, cell: { width: 0, height: 30 } })
    await client.waitFor(() => client.errors.length > 0, 5000, "an error")
    expect(client.errors[0]!.message).toContain("cell size")
  }, 30_000)
})
