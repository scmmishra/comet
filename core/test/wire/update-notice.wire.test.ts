import { expect, test } from "bun:test"
import { startWireWorld } from "./harness"

test("a newer release reaches each client in the core's status, and a check that fails says nothing", async () => {
  let answer = () => Response.json({ tag_name: "v999.0.0", draft: false, prerelease: false }), asked = 0
  const github = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (asked++, answer()) })
  const world = await startWireWorld(undefined, { extraEnv: { COMET_RELEASE_URL: `http://127.0.0.1:${github.port}/latest` } })
  try {
    const update = { version: "999.0.0", url: "https://github.com/scmmishra/comet/releases/tag/v999.0.0" }
    const first = await world.connect()
    expect(await first.waitFor(() => first.coreStatus?.update, 8000, "the update")).toEqual(update)
    const second = await world.connect()
    expect((await second.waitFor(() => second.coreStatus, 8000, "core.status")).update).toEqual(update)

    const statusFor = async (appVersion: string) => { const client = await world.connect({ appVersion }); return client.waitFor(() => client.coreStatus, 8000, "core.status") }
    expect((await statusFor("998.9.9")).update).toEqual(update)
    expect((await statusFor("dev")).update).toEqual(update)
    expect(await statusFor("999.0.0")).not.toHaveProperty("update")
    const newer = await world.connect({ appVersion: "999.0.1" })
    newer.send({ type: "core.status" })
    const statuses = () => newer.received.filter((m) => m.type === "core.status")
    await newer.waitFor(() => statuses().length > 1, 8000, "the status it asked for")
    for (const status of statuses()) expect(status).not.toHaveProperty("update")

    answer = () => new Response("", { status: 500 })
    await world.restart()
    const third = await world.connect()
    await third.waitFor(() => asked === 2 && third.coreStatus, 8000, "core.status after a failed check")
    await Bun.sleep(100)
    expect(third.coreStatus).not.toHaveProperty("update")
    expect(third.errors).toEqual([])
  } finally {
    await world.stop()
    github.stop(true)
  }
}, 30_000)
