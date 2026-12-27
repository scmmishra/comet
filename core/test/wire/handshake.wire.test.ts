import { afterEach, describe, expect, test } from "bun:test"
import { PROTOCOL_VERSION } from "@comet/protocol"
import { join } from "node:path"
import { ReferenceWireClient } from "./client"
import { startWireWorld, type WireTestWorld } from "./harness"

const cargo = Bun.TOML.parse(await Bun.file(join(import.meta.dir, "../../../native/Cargo.toml")).text()) as { package: { version: string } }
let world: WireTestWorld | undefined
const raw: ReferenceWireClient[] = []

afterEach(async () => {
  for (const client of raw.splice(0)) client.close()
  await world?.stop()
  world = undefined
})

async function firstFrame(frame: string) {
  world = await startWireWorld()
  const client = await ReferenceWireClient.connectRaw(world.socket)
  raw.push(client)
  client.sendRaw(frame)
  await client.waitFor(() => client.closed, 8000, "close")
  return client
}

const hello = (minProtocol: number, protocol: number) => JSON.stringify({ type: "hello", protocol, minProtocol, appVersion: "0.0.0-wire" })

describe("wire: handshake", () => {
  test("a compatible hello gets a welcome, then the settings and the tabs", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    expect(client.welcome).toMatchObject({ type: "welcome", ok: true, protocol: PROTOCOL_VERSION, home: world.home })
    expect(client.welcome!.hostname).not.toBe("")
    expect(client.welcome!.instance).not.toBe("")
    expect(client.welcome!.coreVersion).toBe(cargo.package.version)
    expect(client.welcome!.features.length).toBeGreaterThan(0)
    await client.waitFor(() => client.settings && client.received.some((m) => m.type === "tabs"), 8000, "settings and tabs")
    expect(client.received[0]?.type).toBe("welcome")
  })

  test("an app that also speaks a newer protocol agrees on the core's", async () => {
    world = await startWireWorld()
    const client = await world.connect({ minProtocol: 1, protocol: PROTOCOL_VERSION + 1 })
    expect(client.welcome?.protocol).toBe(PROTOCOL_VERSION)
    client.send({ type: "agents.get" })
    await client.waitFor(() => client.agents.size > 0, 8000, "agents")
  })

  test("an app that speaks only version 1 still connects", async () => {
    world = await startWireWorld()
    expect((await world.connect({ minProtocol: 1, protocol: 1 })).welcome?.protocol).toBe(1)
  })

  test.each([
    [3, 4],
    [0, 0],
  ])("refuses an app that speaks v%i to v%i, and says why", async (min, max) => {
    const client = await firstFrame(hello(min, max))
    expect(client.closeCode).toBe(4000)
    const welcome = client.received[0]
    expect(welcome).toMatchObject({ type: "welcome", ok: false })
    if (welcome?.type === "welcome" && !welcome.ok) expect(welcome.reason).toMatch(min > 0 ? /v\d/ : /protocol version/i)
    await expect(world!.connect({ minProtocol: min, protocol: max })).rejects.toThrow(/Handshake refused/)
  })

  test("refuses a request sent before the hello", async () => {
    const client = await firstFrame(JSON.stringify({ type: "agents.get" }))
    expect(client.closeCode).toBe(4001)
    expect(client.received).toEqual([expect.objectContaining({ type: "welcome", ok: false })])
  })

  test("answers a second hello with an error and stays open", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    client.sendRaw(hello(PROTOCOL_VERSION, PROTOCOL_VERSION))
    await client.waitFor(() => client.errors.length > 0, 8000, "error")
    expect(client.closed).toBe(false)
    client.send({ type: "agents.get" })
    await client.waitFor(() => client.agents.size > 0, 8000, "agents after a second hello")
  })
})
