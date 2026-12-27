import { afterEach, expect, test } from "bun:test"
import { applyOps, type CoreMessage, type TabInfo, type UiNode } from "@comet/protocol"
import { join } from "node:path"
import { startWireWorld, type WireTestWorld } from "./harness"

let world: WireTestWorld | undefined
afterEach(async () => { await world?.stop(); world = undefined })

const COUNTER_PLUGIN = join(import.meta.dir, "fakes", "counter-plugin")

test("a plugin installed from a folder is built, drawn and clicked after a restart", async () => {
  world = await startWireWorld()
  const installer = await world.connect()
  const listed = () => installer.received.findLast((m) => m.type === "plugins")?.plugins.find((plugin) => plugin.name === "counter")
  installer.send({ type: "plugin.add", source: COUNTER_PLUGIN })
  await installer.waitFor(() => listed() !== undefined, 10_000, "the installed plugin")
  installer.send({ type: "plugin.toggle", name: "counter", on: true })
  await installer.waitFor(() => listed()?.everywhere === true, 5000, "the plugin turned on")

  // An install reloads the plugins a moment later, which would drop a panel opened right after it.
  await world.restart()
  const c = await world.connect()
  const tab: TabInfo = { id: "t1", title: "New session", project: world.repoDir, terminals: [], agent: "codex", model: "default", permissionMode: "default" }
  c.send({ type: "tabs.save", tabs: [tab], active: "t1" })
  c.send({ type: "panel.open", tabId: "t1", panel: "counter.main" })

  const nodes = () => {
    const drawn: Record<number, UiNode> = {}
    for (const m of c.received as readonly CoreMessage[]) {
      if (m.type !== "plugin.ops" || m.plugin !== "counter") continue
      if (m.reset) for (const id of Object.keys(drawn)) delete drawn[Number(id)]
      applyOps(drawn, m.ops)
    }
    return Object.values(drawn)
  }
  await c.waitFor(() => nodes().some((node) => node.text === "Count 0"), 10_000, "the drawn panel")
  const { handler } = nodes().find((node) => node.type === "button")!.props.onClick as { handler: number }
  c.send({ type: "plugin.event", plugin: "counter", handler, args: [] })
  await c.waitFor(() => nodes().some((node) => node.text === "Count 1"), 5000, "the click")
}, 30_000)

test("a setting the core refuses is answered to the client that asked, with its request", async () => {
  world = await startWireWorld()
  const [asker, other] = [await world.connect(), await world.connect()]
  const errors = (c: typeof asker) => c.received.flatMap((m) => (m.type === "error" ? [m] : []))
  asker.send({ type: "settings.update", change: { project: { dir: "web", settings: { name: "Web" } } }, reqId: "s-1" })
  asker.send({ type: "plugin.setting", name: "ghost", key: "repo", value: "a/b", reqId: "s-2" })
  await asker.waitFor(() => errors(asker).length === 2, 5000, "both refusals")
  expect(errors(asker)).toEqual([
    { type: "error", message: "A project is named by its absolute folder.", reqId: "s-1" },
    { type: "error", message: "Comet could not save repo for ghost", detail: "No plugin named ghost is installed.", reqId: "s-2" },
  ])
  await other.waitFor(() => other.received.some((m) => m.type === "plugins"), 5000, "the plugins, sent after the refusal")
  expect(errors(other)).toEqual([])
}, 15_000)
