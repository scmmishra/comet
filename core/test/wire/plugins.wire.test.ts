import { afterEach, expect, test } from "bun:test"
import { applyOps, PARTIAL_LAYOUTS, PROTOCOL_FEATURES, REQUEST_DONE, type CoreMessage, type TabInfo, type UiNode } from "@comet/protocol"
import type { ReferenceWireClient } from "./client"
import { cpSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { startWireWorld, type WireTestWorld } from "./harness"

let world: WireTestWorld | undefined
afterEach(async () => { await world?.stop(); world = undefined })

const COUNTER_PLUGIN = join(import.meta.dir, "fakes", "counter-plugin"), WHERE_PLUGIN = join(import.meta.dir, "fakes", "where-plugin"), SLOW_PLUGIN = join(import.meta.dir, "fakes", "slow-plugin")

/** What the plugin has drawn for a client, over all of its tabs. */
function drawn(c: ReferenceWireClient, plugin: string) {
  const nodes: Record<number, UiNode> = {}
  for (const m of c.received as readonly CoreMessage[]) {
    if (m.type !== "plugin.ops" || m.plugin !== plugin) continue
    if (m.reset) for (const id of Object.keys(nodes)) delete nodes[Number(id)]
    applyOps(nodes, m.ops)
  }
  return Object.values(nodes)
}
const press = (c: ReferenceWireClient, plugin: string) => c.send({ type: "plugin.event", plugin, handler: (drawn(c, plugin).find((node) => node.type === "button")!.props.onClick as { handler: number }).handler, args: [] })
const newTab = (project: string): TabInfo => ({ id: "t1", title: "New session", project, terminals: [], agent: "codex", model: "default", permissionMode: "default" })

test("a plugin installed from a folder is built, drawn and clicked after a restart", async () => {
  world = await startWireWorld()
  const installer = await world.connect()
  const listed = () => installer.received.findLast((m) => m.type === "plugins")?.plugins.find((plugin) => plugin.name === "counter")
  installer.send({ type: "plugin.add", source: COUNTER_PLUGIN })
  await installer.waitFor(() => listed() !== undefined, 10_000, "the installed plugin")
  installer.send({ type: "plugin.toggle", name: "counter", on: true })
  await installer.waitFor(() => listed()?.everywhere === true, 5000, "the plugin turned on")

  await world.restart()
  const c = await world.connect()
  c.send({ type: "tabs.save", tabs: [newTab(world.repoDir)], active: "t1" })
  c.send({ type: "panel.open", tabId: "t1", panel: "counter.main" })
  await c.waitFor(() => drawn(c, "counter").some((node) => node.text === "Count 0"), 10_000, "the drawn panel")
  press(c, "counter")
  await c.waitFor(() => drawn(c, "counter").some((node) => node.text === "Count 1"), 5000, "the click")
}, 30_000)

test("an open view keeps what it holds while another plugin is installed, changed and removed", async () => {
  world = await startWireWorld()
  const plugins = join(world.cometHome, "plugins"), other = join(world.home, "other"), counts = () => drawn(c, "counter").map((node) => node.text)
  cpSync(COUNTER_PLUGIN, join(plugins, "counter"), { recursive: true })
  cpSync(WHERE_PLUGIN, other, { recursive: true })
  writeFileSync(join(other, "package.json"), JSON.stringify({ name: "comet-where", version: "1.0.0", comet: { name: "where", api: "*" } }))
  writeFileSync(join(world.cometHome, "plugins.json"), JSON.stringify({ everywhere: ["counter", "where"] }))
  const c = await world.connect()
  const cards = () => c.received.findLast((m) => m.type === "layout")?.layout.cards.map((card) => card.id).join()
  c.send({ type: "tabs.save", tabs: [newTab(world.repoDir)], active: "t1" })
  c.send({ type: "panel.open", tabId: "t1", panel: "counter.main" })
  await c.waitFor(() => counts().includes("Count 0"), 10_000, "the counter")
  press(c, "counter")
  await c.waitFor(() => counts().includes("Count 1"), 5000, "the click")
  const from = c.received.length, resets = (plugin: string) => c.received.slice(from).filter((m) => m.type === "plugin.ops" && m.plugin === plugin && m.reset).length

  expect(await c.request({ type: "plugin.add", source: other }, 10_000)).toMatchObject({ type: "done" })
  await c.waitFor(() => cards() === "where.main", 10_000, "the installed plugin's card")
  // A new file in place of the old: Bun may install files as hard links.
  writeFileSync(join(other, "package.json.new"), readFileSync(join(other, "package.json"), "utf8").replace("1.0.0", "1.0.1"))
  renameSync(join(other, "package.json.new"), join(other, "package.json"))
  expect(await c.request({ type: "plugins.update", names: ["where"] }, 10_000)).toMatchObject({ type: "done" })
  await c.waitFor(() => resets("where") > 0, 10_000, "the changed plugin's restart")
  await c.waitFor(() => cards() === "where.main", 10_000, "its card again")
  expect(await c.request({ type: "plugin.remove", name: "where" }, 10_000)).toMatchObject({ type: "done" })
  await c.waitFor(() => cards() === "", 10_000, "the card gone")
  expect([resets("counter"), counts().includes("Count 1")]).toEqual([0, true])
}, 60_000)

test("the panel of a quick plugin shows while a slow one still starts, and the slow one's card comes later", async () => {
  world = await startWireWorld()
  for (const [name, folder] of [["counter", COUNTER_PLUGIN], ["slow", SLOW_PLUGIN]] as const) cpSync(folder, join(world.cometHome, "plugins", name), { recursive: true })
  writeFileSync(join(world.cometHome, "plugins.json"), JSON.stringify({ everywhere: ["slow", "counter"] }))
  await world.restart()
  const older = await world.connect({ features: PROTOCOL_FEATURES.filter((f) => f !== PARTIAL_LAYOUTS) })
  const c = await world.connect(), late = await world.connect(), project = world.repoDir
  c.send({ type: "tabs.save", tabs: [newTab(project)], active: "t1" })
  c.send({ type: "panel.open", tabId: "t1", panel: "counter.main" })
  c.send({ type: "project.get", project, part: "plugins" })
  c.send({ type: "setups.get", project, reqId: "s-1" })
  const layouts = (of: typeof c) => of.received.flatMap((m) => (m.type === "layout" ? [[...m.layout.panels, ...m.layout.cards].map((view) => view.id)] : []))
  const offered = () => c.received.flatMap((m) => (m.type === "project" && m.part === "plugins" ? [[...m.value.panels, ...m.value.setups].map((entry) => entry.id)] : []))
  const setups = () => c.received.flatMap((m) => (m.type === "setups" ? [[m.reqId, ...m.setups.map((setup) => setup.id)]] : []))
  await c.waitFor(() => c.received.some((m) => m.type === "panel.show") && offered().at(-1)?.length === 1 && setups().length === 1, 10_000, "the quick plugin")
  expect([layouts(c).at(-1), offered().at(-1), setups()]).toEqual([["counter.main"], ["counter.main"], [["s-1"]]])
  await c.waitFor(() => drawn(c, "counter").some((node) => node.text === "Count 0"), 5000, "the drawn panel")
  older.send({ type: "layout.get", tabId: "t1" })
  await Bun.sleep(400)
  expect(layouts(older), "an older client takes only whole layouts").toEqual([])

  writeFileSync(join(world.cometHome, "start-slow"), "")
  await c.waitFor(() => offered().length > 1 && setups().length > 1 && layouts(late).at(-1)?.length === 2, 10_000, "the slow plugin")
  expect([layouts(c).at(-1), offered().at(-1), setups().at(-1)]).toEqual([["counter.main", "slow.main"], ["counter.main", "slow.slow"], ["s-1", "slow.slow"]])
  await older.waitFor(() => layouts(older).length > 0, 5000, "the whole layout")
  expect(layouts(older).filter((ids) => ids.length !== 2)).toEqual([])
  expect(c.errors).toEqual([])
}, 40_000)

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
  expect(asker.received.some((m) => m.type === "done")).toBe(false)
}, 15_000)

test("a request with no reply of its own is answered once it is done, after what it changed", async () => {
  world = await startWireWorld()
  const [asker, other, older] = [await world.connect(), await world.connect(), await world.connect({ features: PROTOCOL_FEATURES.filter((f) => f !== REQUEST_DONE) })]
  expect(asker.welcome!.features).toContain(REQUEST_DONE)
  const answers = (c: typeof asker) => c.received.filter((m) => "reqId" in m), before = (id: string) => asker.received.slice(0, asker.received.findIndex((m) => m.type === "done" && m.reqId === id))
  const counter = (messages: readonly CoreMessage[]) => messages.findLast((m) => m.type === "plugins")?.plugins.find((plugin) => plugin.name === "counter")
  const font = (uiFont: string) => ({ type: "settings.update", change: { appearance: { uiFont } } }) as const

  expect(await asker.request({ type: "plugin.add", source: COUNTER_PLUGIN }, 10_000)).toEqual({ type: "done", reqId: "req-1" })
  expect(counter(before("req-1"))).toBeDefined()
  expect(await asker.request({ type: "plugin.setting", name: "counter", key: "label", value: "Ada" })).toEqual({ type: "done", reqId: "req-2" })
  expect(counter(before("req-2"))?.values).toEqual({ label: "Ada" })
  expect(await asker.request(font("Avenir"))).toEqual({ type: "done", reqId: "req-3" })
  expect(before("req-3").findLast((m) => m.type === "settings")?.settings.appearance.uiFont).toBe("Avenir")
  await expect(asker.request({ type: "plugin.remove", name: "ghost" })).rejects.toThrow("Comet could not remove ghost")
  expect(await asker.request({ type: "file.check", path: world.repoDir })).toMatchObject({ type: "file.checked", reqId: "req-5" })

  older.send({ ...font("Menlo"), reqId: "o-1" })
  asker.send(font("Futura"))
  asker.send({ type: "plugin.setting", name: "counter", key: "label", value: "Bo" })
  await older.waitFor(() => older.settings?.appearance.uiFont === "Futura" && counter(older.received)?.values.label === "Bo", 5000, "both saves with no answer")
  expect(await asker.request(font("Ava"))).toEqual({ type: "done", reqId: "req-6" })
  expect(answers(asker)).toHaveLength(6)
  expect([...answers(other), ...answers(older)]).toEqual([])
}, 30_000)

test("a plugin that could not start for a missing setting draws once the setting is saved", async () => {
  world = await startWireWorld()
  const folder = join(world.cometHome, "plugins", "needy")
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, "package.json"), JSON.stringify({ comet: { name: "needy", api: "*", settings: [{ key: "repo", title: "Repository", type: "string", required: true }] } }))
  writeFileSync(
    join(folder, "index.tsx"),
    `import { definePlugin, Text } from "@comet/plugin"
export default definePlugin((comet) => {
  const repo = comet.settings.get("repo")
  if (!repo) throw new Error("Needs a repository")
  comet.card("main", { title: "Main", view: () => <Text>{repo}</Text> })
})
`,
  )
  writeFileSync(join(world.cometHome, "plugins.json"), JSON.stringify({ everywhere: ["needy"] }))
  await world.restart()
  const c = await world.connect()
  c.send({ type: "tabs.save", tabs: [{ id: "t1", title: "New session", project: world.repoDir, terminals: [], agent: "codex", model: "default", permissionMode: "default" }], active: "t1" })
  c.send({ type: "layout.get", tabId: "t1" })
  await c.waitFor(() => c.errors.some((m) => m.detail === "Needs a repository"), 10_000, "the failed start")
  c.send({ type: "plugin.setting", name: "needy", key: "repo", value: "web" })
  await c.waitFor(() => c.received.some((m) => m.type === "layout" && m.layout.cards.some((card) => card.id === "needy.main")), 10_000, "the plugin's card")
}, 30_000)

test("a plugin on in a project is on in its worktree too, and its views follow the tab there", async () => {
  world = await startWireWorld()
  const side = join(world.home, "side")
  world.git("worktree", "add", "-q", side)
  cpSync(WHERE_PLUGIN, join(world.cometHome, "plugins", "where"), { recursive: true })
  writeFileSync(join(world.cometHome, "plugins.json"), JSON.stringify({ projects: { [world.repoDir]: ["where"] } }))
  await world.restart()
  const c = await world.connect()
  c.send({ type: "tabs.save", tabs: [{ id: "t1", title: "New session", project: world.repoDir, terminals: [], agent: "codex", model: "default", permissionMode: "default" }], active: "t1" })
  c.send({ type: "layout.get", tabId: "t1" })
  const layouts = () => c.received.flatMap((m) => (m.type === "layout" && m.layout.cards.length ? [m.layout.cards.map((card) => card.id)] : []))
  await c.waitFor(() => layouts().length === 1, 10_000, "the card")
  c.send({ type: "tab.move", tabId: "t1", project: side })
  await c.waitFor(() => layouts().length === 2, 10_000, "the card in the worktree")
  expect(layouts()).toEqual([["where.main"], ["where.main"]])
  const handlers = () => c.received.flatMap((m) => (m.type === "plugin.ops" ? m.ops : [])).flatMap((op) => (op.op === "set" && op.key === "onClick" ? [(op.value as { handler: number }).handler] : []))
  await c.waitFor(() => handlers().length === 2, 5000, "the button drawn again")
  const handler = handlers().at(-1)!
  c.send({ type: "plugin.event", plugin: "where", handler, args: [] })
  await c.waitFor(() => c.received.some((m) => m.type === "notice" && m.message === side), 5000, "the click in the worktree")
}, 30_000)

test("a broken plugins.json answers the plugin list with what is wrong, and stays as it is", async () => {
  world = await startWireWorld()
  const file = join(world.cometHome, "plugins.json"), broken = '{ "everywhere": ["demo"], // on\n'
  mkdirSync(join(world.cometHome, "plugins", "demo"), { recursive: true })
  writeFileSync(file, broken)
  const c = await world.connect()
  const problems = () => c.received.flatMap((m) => (m.type === "plugins" ? [m.problem] : []))
  c.send({ type: "plugins.get" })
  await c.waitFor(() => problems().length > 0, 5000, "the plugin list")
  c.send({ type: "plugin.toggle", name: "demo", on: true })
  await c.waitFor(() => c.errors.some((m) => m.message === "Comet could not turn demo on"), 5000, "the refused toggle")
  expect(new Set(problems())).toEqual(new Set([`${file} is not valid JSON, so no plugin is on.`]))
  expect(readFileSync(file, "utf8")).toBe(broken)

  writeFileSync(file, '{ "everywhere": ["demo"] }')
  const last = await c.waitFor(() => c.received.findLast((m) => m.type === "plugins" && !m.problem), 5000, "the list once the user fixed the file")
  expect(last).toMatchObject({ plugins: [{ name: "demo", everywhere: true }] })
}, 30_000)

test("a plugin setting changed outside the app sends every client the new value", async () => {
  world = await startWireWorld()
  cpSync(COUNTER_PLUGIN, join(world.cometHome, "plugins", "counter"), { recursive: true })
  await world.restart()
  const [c, other] = [await world.connect(), await world.connect()]
  const label = (client: typeof c) => client.received.findLast((m) => m.type === "plugins")?.plugins.find((plugin) => plugin.name === "counter")?.values.label
  c.send({ type: "plugins.get" })
  await c.waitFor(() => c.received.some((m) => m.type === "plugins"), 5000, "the plugin list")

  // `comet plugin set` runs in its own process and renames a finished file into place.
  const file = join(world.cometHome, "plugin-settings", "counter.json")
  for (const value of ["Ada", "Bo"]) {
    writeFileSync(`${file}.1.tmp`, JSON.stringify({ label: value }))
    renameSync(`${file}.1.tmp`, file)
    for (const client of [c, other]) await client.waitFor(() => label(client) === value, 5000, `the value ${value}`)
  }
}, 30_000)
