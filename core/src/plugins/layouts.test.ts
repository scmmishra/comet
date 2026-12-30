import { expect, test } from "bun:test"
import { panelInstanceId, type CoreMessage, type TabInfo } from "@comet/protocol"
import { tempFolder, until, useTempHome } from "../test-support"
import { harness, installPlugin, turnOn } from "./test-plugins"

useTempHome()

const SUPPORT = `
import { definePlugin, Item, List, Text } from "@comet/plugin"

export default definePlugin((comet) => {
  comet.sidebar("inbox", { title: "Inbox", view: (ctx) => <List><Item title="One" onSelect={() => ctx.open("support.conversation", { id: 1 })} /></List> })
  comet.panel("conversation", { title: (params) => "#" + params.id, params: ["id"], single: true, view: (ctx) => <Text>{String(ctx.params.id)}<Item title="Close" onSelect={() => ctx.close()} /></Text> })
  comet.panel("notes", { title: "Notes", view: () => <Text>notes</Text> })
  comet.panel("log", { title: (params) => "Log " + params.id, params: ["id"], view: (ctx) => <Text>{String(ctx.params.id)}</Text> })
  comet.panel("broken", { title: "Broken", view: () => { throw new Error("no data") } })
  comet.card("status", { title: "Status", view: () => <Text>ok</Text> })
  comet.card("empty", { title: "Empty", view: () => null })
  comet.card("faulty", { title: "Faulty", view: () => { throw new Error("card failed") } })
  comet.command("open", { title: "Open conversation…", input: "Conversation id", run: (ctx, input) => ctx.open("support.conversation", { id: Number(input) }) })
  comet.setup("support", { title: "Support", sidebar: "support.inbox", panels: ["support.notes", "elsewhere.panel"], hideCards: ["support.empty", "support.faulty"] })
})
`

function support() {
  installPlugin("support", SUPPORT)
  turnOn({ everywhere: ["support"] })
  return harness()
}

test("a setup lays out the tab with what is on, and leaves out what is not", async () => {
  const { plugins, layouts, saved, layout, ids } = support()
  await layouts.openSetup("tab-1", "support.support")
  expect(saved["tab-1"]).toEqual({ sidebar: "support.inbox", panels: [{ panel: "support.notes", params: {} }, { panel: "elsewhere.panel", params: {} }], hiddenCards: ["support.empty", "support.faulty"] })
  expect(ids(layout("tab-1"))).toEqual({ sidebar: "support.inbox", panels: ["support.notes"], cards: ["support.status"] })
  plugins.stop()
}, 20_000)

test("opens a panel instance once, shows it, and closes it", async () => {
  const { plugins, layouts, saved, sent, layout } = support()
  const id = panelInstanceId("support.conversation", { id: 1 })
  await layouts.openPanel("tab-1", "support.conversation", { id: 1 })
  await layouts.openPanel("tab-1", "support.conversation", { id: 1 })
  expect(saved["tab-1"]?.panels).toEqual([{ panel: "support.conversation", params: { id: 1 } }])
  expect(layout("tab-1")?.panels).toEqual([expect.objectContaining({ id, title: "#1", plugin: "support" })])
  expect(sent.filter((message) => message.type === "panel.show")).toHaveLength(2)

  await layouts.closePanel("tab-1", id)
  expect(saved["tab-1"]?.panels).toEqual([])
  expect(layout("tab-1")?.panels).toEqual([])
  plugins.stop()
}, 20_000)

test("refuses a panel or command that is not on, and a panel that lacks its parameters", async () => {
  const { plugins, layouts, project } = support()
  await expect(layouts.openPanel("tab-1", "other.panel")).rejects.toThrow("No plugin on in this project")
  await expect(layouts.openPanel("tab-1", "support.conversation")).rejects.toThrow("needs id")
  await expect(plugins.command("tab-1", project, "support.missing")).rejects.toThrow("No plugin on in this project")
  plugins.stop()
}, 20_000)

test("a view opens and closes panels through the core", async () => {
  const { plugins, layouts, saved, handler } = support()
  await layouts.openSetup("tab-1", "support.support")
  await until(() => handler("support", "item", "onSelect", "One") !== undefined)
  await plugins.event("support", handler("support", "item", "onSelect", "One")!, [])
  await until(() => saved["tab-1"]!.panels.some((open) => open.panel === "support.conversation"))
  await until(() => handler("support", "item", "onSelect", "Close") !== undefined)
  await plugins.event("support", handler("support", "item", "onSelect", "Close")!, [])
  await until(() => !saved["tab-1"]!.panels.some((open) => open.panel === "support.conversation"))
  expect(saved["tab-1"]!.panels).toEqual([{ panel: "support.notes", params: {} }, { panel: "elsewhere.panel", params: {} }])
  plugins.stop()
}, 20_000)

test("a command with input opens the panel it names", async () => {
  const { plugins, project, saved, sent } = support()
  await plugins.command("tab-1", project, "support.open", "7")
  const id = panelInstanceId("support.conversation", { id: 7 })
  await until(() => sent.some((message) => message.type === "panel.show" && message.id === id))
  expect(saved["tab-1"]?.panels).toEqual([{ panel: "support.conversation", params: { id: 7 } }])
  plugins.stop()
}, 20_000)

test("a single panel replaces its open instance in place, and other panels keep theirs", async () => {
  const { plugins, layouts, saved, layout } = support()
  await layouts.openPanel("tab-1", "support.conversation", { id: 1 })
  await layouts.openPanel("tab-1", "support.notes")
  await layouts.openPanel("tab-1", "support.notes")
  await layouts.openPanel("tab-1", "support.log", { id: 1 })
  await layouts.openPanel("tab-1", "support.conversation", { id: 2 })
  await layouts.openPanel("tab-1", "support.log", { id: 2 })
  expect(saved["tab-1"]?.panels).toEqual([
    { panel: "support.conversation", params: { id: 2 } },
    { panel: "support.notes", params: {} },
    { panel: "support.log", params: { id: 1 } },
    { panel: "support.log", params: { id: 2 } },
  ])
  expect(layout("tab-1")?.panels.map((panel) => panel.title)).toEqual(["#2", "Notes", "Log 1", "Log 2"])
  plugins.stop()
}, 20_000)

test("a panel that cannot be drawn is closed, and a card that cannot is left out, each reported once", async () => {
  const { plugins, layouts, saved, layout, errors, ids } = support()
  await layouts.openPanel("tab-1", "support.notes")
  await layouts.openPanel("tab-1", "support.broken")
  expect(saved["tab-1"]?.panels).toEqual([{ panel: "support.notes", params: {} }])
  expect(ids(layout("tab-1"))).toEqual({ sidebar: undefined, panels: ["support.notes"], cards: ["support.status", "support.empty"] })
  await layouts.send("tab-1")
  expect(errors().filter((error) => error.includes("support.broken"))).toEqual(["support.broken could not be drawn, so it was closed: no data"])
  expect(errors().filter((error) => error.includes("support.faulty"))).toEqual(["support.faulty could not be drawn, so it was left out: card failed"])
  plugins.stop()
}, 20_000)

const SHAKY = `
import { definePlugin, Text } from "@comet/plugin"

export default definePlugin((comet) => {
  comet.sidebar("side", { title: "Side", view: () => { throw new Error("no list") } })
  comet.panel("page", { title: "Page", view: () => <Text>page</Text> })
  comet.setup("shaky", { title: "Shaky", sidebar: "shaky.side", panels: ["shaky.page"] })
})
`

test("a sidebar that cannot be drawn is closed, and a panel that cannot leaves the sidebar open", async () => {
  installPlugin("support", SUPPORT)
  installPlugin("shaky", SHAKY)
  turnOn({ everywhere: ["support", "shaky"] })
  const { plugins, layouts, saved, layout, errors, ids } = harness()
  await layouts.openSetup("tab-1", "support.support")
  await layouts.openPanel("tab-1", "support.broken")
  expect(saved["tab-1"]).toEqual({ sidebar: "support.inbox", panels: [{ panel: "support.notes", params: {} }, { panel: "elsewhere.panel", params: {} }], hiddenCards: ["support.empty", "support.faulty"] })

  await layouts.openSetup("tab-2", "shaky.shaky")
  expect(saved["tab-2"]).toEqual({ panels: [{ panel: "shaky.page", params: {} }], hiddenCards: [] })
  expect(ids(layout("tab-2"))).toEqual({ sidebar: undefined, panels: ["shaky.page"], cards: ["support.status", "support.empty"] })
  expect(errors()).toContain("shaky.side could not be drawn, so it was closed: no list")
  plugins.stop()
}, 20_000)

test("lays out a tab once when two sends overlap, from the later one", async () => {
  const { plugins, layouts, sent } = support()
  await layouts.send("tab-1")
  sent.length = 0
  await Promise.all([layouts.send("tab-1"), layouts.send("tab-1")])
  expect(sent.filter((message) => message.type === "layout")).toHaveLength(1)
  plugins.stop()
}, 20_000)

test("two clients that ask for one tab at once both get its layout", async () => {
  const { plugins, layouts, ids } = support()
  await layouts.openSetup("tab-1", "support.support")
  const phone: CoreMessage[] = [], tablet: CoreMessage[] = []
  await Promise.all([layouts.send("tab-1", (message) => phone.push(message)), layouts.send("tab-1", (message) => tablet.push(message))])
  for (const got of [phone, tablet]) expect(got.map((message) => message.type === "layout" && ids(message.layout).sidebar)).toEqual(["support.inbox"])
  plugins.stop()
}, 20_000)

test("a reload lays out again each tab still open, and gives a card that failed another try", async () => {
  const { plugins, layouts, reload, sent, errors } = support()
  await layouts.send("tab-1")
  await layouts.send("tab-2")
  layouts.dropTab("tab-2")
  expect(errors().filter((error) => error.includes("support.faulty"))).toHaveLength(2)
  sent.length = 0
  await reload()
  expect([...new Set(sent.flatMap((message) => (message.type === "layout" ? [message.tabId] : [])))]).toEqual(["tab-1"])
  expect(errors().filter((error) => error.includes("support.faulty"))).toHaveLength(1)
  plugins.stop()
}, 20_000)

const blocks = (ms: number) => `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms})`
/** Its sidebar takes a while to draw, and its button keeps it busy. */
const slow = (startMs: number, drawMs: number) => `
import { definePlugin, Button, Text } from "@comet/plugin"
${blocks(startMs)}
export default definePlugin((comet) => {
  comet.sidebar("side", { title: "Slow side", view: () => { ${blocks(drawMs)}; return <Button label="Work" onClick={() => { ${blocks(600)} }} /> } })
  comet.panel("page", { title: "Slow page", view: () => <Text>page</Text> })
  comet.setup("slow", { title: "Slow", sidebar: "slow.side", panels: ["support.notes", "slow.page"], hideCards: ["support.empty", "support.faulty"] })
})
`
const SAVED = { sidebar: "slow.side", panels: [{ panel: "support.notes", params: {} }, { panel: "slow.page", params: {} }], hiddenCards: ["support.empty", "support.faulty"] }

/** Beside a plugin that has started already. One that is not to start slowly has started too, however slow the machine is. */
async function withSlow(startMs: number, drawMs: number, options?: Parameters<typeof harness>[0]) {
  installPlugin("support", SUPPORT)
  installPlugin("slow", slow(startMs, drawMs))
  turnOn({ everywhere: ["support"] })
  const run = harness(options)
  await run.offers(run.project)
  turnOn({ everywhere: ["slow", "support"] })
  if (!startMs) await run.offers(run.project)
  run.saved["tab-1"] = SAVED
  const shape = (message: CoreMessage) => (message.type === "layout" ? [{ ...run.ids(message.layout), lateSidebar: message.layout.lateSidebar, latePanels: message.layout.latePanels }] : [])
  return { ...run, shapes: (messages: readonly CoreMessage[] = run.sent) => messages.flatMap(shape) }
}
const FIRST = { sidebar: undefined, panels: ["support.notes"], cards: ["support.status"], lateSidebar: "slow.side", latePanels: ["slow.page"] }
const WHOLE = { sidebar: "slow.side", panels: ["support.notes", "slow.page"], cards: ["support.status"], lateSidebar: undefined, latePanels: undefined }

for (const [what, startMs, drawMs] of [["start", 400, 0], ["draw", 0, 400]] as const) {
  test(`a plugin slow to ${what} gets its views in a later layout for all, and what is saved stays`, async () => {
    const { plugins, layouts, saved, errors, shapes } = await withSlow(startMs, drawMs)
    const phone: CoreMessage[] = []
    await layouts.send("tab-1", (message) => phone.push(message))
    expect([shapes(phone), shapes()]).toEqual([[FIRST], [WHOLE]])
    expect([saved["tab-1"], errors()]).toEqual([SAVED, []])
    plugins.stop()
  }, 20_000)
}

test("a client that got the first layout gets the rest, also when another client asks meanwhile", async () => {
  const { plugins, layouts, shapes } = await withSlow(0, 400)
  const phone: CoreMessage[] = [], tablet: CoreMessage[] = []
  const first = layouts.send("tab-1", (message) => phone.push(message))
  await until(() => phone.length === 1)
  await Bun.sleep(250)
  await Promise.all([first, layouts.send("tab-1", (message) => tablet.push(message))])
  expect(shapes(phone)).toEqual([FIRST])
  expect(shapes().at(-1)).toEqual(WHOLE)
  plugins.stop()
}, 20_000)

test("a plugin that never draws is closed once its time is over, and only then", async () => {
  const { plugins, layouts, saved, errors, shapes } = await withSlow(0, 1_000, { showTimeoutMs: 300 })
  await layouts.send("tab-1")
  expect(shapes()).toEqual([FIRST, { ...FIRST, lateSidebar: undefined, latePanels: undefined }])
  expect(saved["tab-1"]).toEqual({ panels: [{ panel: "support.notes", params: {} }], hiddenCards: SAVED.hiddenCards })
  expect(errors().map((error) => error.split(",")[0])).toEqual(["slow.side could not be drawn", "slow.page could not be drawn"])
  plugins.stop()
}, 20_000)

test("views on screen stay while their plugin is busy, but not once it starts again", async () => {
  const { plugins, layouts, sent, handler, layout, shapes, reload } = await withSlow(0, 0)
  await layouts.send("tab-1")
  await until(() => handler("slow", "button", "onClick") !== undefined)
  const side = layout("tab-1")!.sidebar
  await plugins.event("slow", handler("slow", "button", "onClick")!, [])
  sent.length = 0
  await layouts.openPanel("tab-1", "support.log", { id: 1 })
  const log = panelInstanceId("support.log", { id: 1 }), more = { ...WHOLE, panels: [...WHOLE.panels, log] }
  expect(shapes()).toEqual([more, more])
  expect(sent.flatMap((message) => (message.type === "layout" ? [message.layout.sidebar] : []))).toEqual([side, side])

  installPlugin("slow", slow(0, 400))
  sent.length = 0
  await reload()
  // A layout goes out while `slow` starts again, and another while it draws, unless the start was quick. None of them has its views.
  const after = shapes(), early = after.slice(0, -1)
  expect(after.at(-1)).toEqual(more)
  expect(early.length).toBeGreaterThan(0)
  expect(early.map(({ sidebar, panels }) => [sidebar, panels?.includes("slow.page")])).toEqual(early.map(() => [undefined, false]))
  plugins.stop()
}, 20_000)

test("shows a panel only once a layout has it", async () => {
  const { plugins, layouts, sent } = await withSlow(0, 400)
  const order = () => sent.flatMap((message): (string | string[])[] => (message.type === "panel.show" ? [message.id] : message.type === "layout" ? [message.layout.panels.map((panel) => panel.id)] : []))
  await layouts.openPanel("tab-1", "slow.page")
  expect(order()).toEqual([["support.notes"], ["support.notes", "slow.page"], "slow.page"])
  sent.length = 0
  await layouts.openPanel("tab-1", "slow.page")
  expect(order()).toEqual(["slow.page"])
  plugins.stop()
}, 20_000)

const MOVER = `
import { definePlugin, Text } from "@comet/plugin"

export default definePlugin((comet) => {
  comet.sidebar("side", { title: "Side", view: (ctx) => <Text>{ctx.project.path}</Text> })
  comet.panel("page", { title: "Page", view: (ctx) => <Text>{ctx.project.path}</Text> })
  comet.setup("mover", { title: "Mover", sidebar: "mover.side", panels: ["mover.page"] })
})
`

test("a tab that moves draws its views again in its new folder, and keeps them while it stays", async () => {
  installPlugin("mover", MOVER)
  turnOn({ everywhere: ["mover"] })
  const { plugins, layouts, project, folders, sent, nodes, layout, textOf } = harness()
  const shown = () => { const { sidebar, panels } = layout("tab-1")!; return [sidebar!, ...panels].map((view) => textOf("mover", view.root)) }
  await layouts.openSetup("tab-1", "mover.mover")
  await layouts.openSetup("tab-2", "mover.mover")
  await until(() => shown().every((text) => text === project))
  const before = layout("tab-1"), stays = layout("tab-2")
  await layouts.resend("tab-1")
  expect(layout("tab-1")).toEqual(before!)
  folders["tab-1"] = "/work/side"
  await layouts.resend("tab-1")
  await until(() => shown().every((text) => text === "/work/side"))
  sent.length = 0
  plugins.resend()
  await until(() => sent.some((message) => message.type === "plugin.ops" && message.reset === true))
  expect(Object.values(nodes.mover!).filter((node) => node.text === project), "only the other tab's views are left there").toHaveLength(2)
  await layouts.resend("tab-2")
  expect(layout("tab-2")).toEqual(stays!)
  sent.length = 0
  await layouts.resend("tab-3")
  expect(sent).toEqual([])
  plugins.stop()
}, 20_000)

test("a tab that moves while a plugin of its old folder still starts keeps the views of its new one", async () => {
  installPlugin("mover", MOVER)
  installPlugin("slow", `import { definePlugin } from "@comet/plugin"\nawait Bun.sleep(400)\nexport default definePlugin(() => {})\n`)
  const { plugins, layouts, project, folders, saved, sent, nodes, layout, textOf } = harness(), side = tempFolder("side")
  turnOn({ everywhere: ["mover"], projects: { [project]: ["slow"] } })
  folders["tab-2"] = side
  await layouts.openSetup("tab-2", "mover.mover")
  saved["tab-1"] = saved["tab-2"]!
  const before = layouts.send("tab-1")
  folders["tab-1"] = side
  await layouts.send("tab-1")
  await before
  const { sidebar, panels } = layout("tab-1")!
  sent.length = 0
  plugins.resend()
  await until(() => sent.some((message) => message.type === "plugin.ops" && message.plugin === "mover" && message.reset === true))
  expect([sidebar!, ...panels].map((view) => textOf("mover", view.root))).toEqual([side, side])
  expect(Object.values(nodes.mover!).filter((node) => node.text === project)).toEqual([])
  plugins.stop()
}, 20_000)

test("a plugin that still starts draws only what the tab's last send asks for, and nothing for a tab that closed", async () => {
  installPlugin("mover", `await Bun.sleep(20)\n${MOVER}`)
  turnOn({ everywhere: ["mover"] })
  const { plugins, layouts, project, folders, saved, sent, layout, textOf } = harness(), side = tempFolder("side")
  saved["tab-1"] = saved["tab-2"] = { sidebar: "mover.side", panels: [], hiddenCards: [] }
  const sends = [layouts.send("tab-1"), layouts.send("tab-2")]
  folders["tab-1"] = side
  sends.push(layouts.send("tab-1"))
  plugins.dropTab("tab-2"); layouts.dropTab("tab-2")
  await Promise.all(sends)
  await until(() => textOf("mover", layout("tab-1")!.sidebar!.root) === side)
  const texts = sent.flatMap((message) => (message.type === "plugin.ops" ? message.ops : [])).flatMap((op) => (op.op === "text" ? [op.text] : []))
  expect([texts.includes(side), texts.includes(project)]).toEqual([true, false])
  plugins.stop()
}, 20_000)

const OPENER = `
import { definePlugin, Text } from "@comet/plugin"

export default definePlugin((comet) => {
  comet.sidebar("side", { title: "Side", view: (ctx) => <Text>{ctx.isOpen("opener.page") ? "open" : "shut"}</Text> })
  comet.panel("page", { title: "Page", view: () => <Text>page</Text> })
  comet.setup("opener", { title: "Opener", sidebar: "opener.side", panels: [] })
})
`

test("tells a view which panels are open in its tab", async () => {
  installPlugin("opener", OPENER)
  turnOn({ everywhere: ["opener"] })
  const { plugins, layouts, layout, textOf } = harness()
  await layouts.openSetup("tab-1", "opener.opener")
  const shown = () => textOf("opener", layout("tab-1")!.sidebar!.root)
  await until(() => shown() === "shut")
  await layouts.openPanel("tab-1", "opener.page")
  await until(() => shown() === "open")
  await layouts.closePanel("tab-1", "opener.page")
  await until(() => shown() === "shut")
  plugins.stop()
}, 20_000)

const WATCHER = `
import { definePlugin, Text } from "@comet/plugin"

export default definePlugin((comet) => {
  const seen = (name, ctx) => <Text>{name} {ctx.visible() ? "on" : "off"}</Text>
  comet.sidebar("side", { title: "Side", view: (ctx) => seen("side", ctx) })
  comet.panel("one", { title: "One", view: (ctx) => seen("one", ctx) })
  comet.panel("two", { title: "Two", view: (ctx) => seen("two", ctx) })
  comet.card("card", { title: "Card", view: (ctx) => seen("card", ctx) })
  comet.setup("watch", { title: "Watch", sidebar: "watcher.side", panels: ["watcher.one", "watcher.two"] })
})
`

test("tells views whether they are on screen, as the active tab, its view pane and the window's focus change", async () => {
  installPlugin("watcher", WATCHER)
  turnOn({ everywhere: ["watcher"] })
  const { plugins, layouts, layout, textOf, screen } = harness()
  const tab = (id: string, panelActive?: string, panelOpen?: boolean): TabInfo => ({ id, title: id, project: "/p", terminals: [], agent: "claude", model: "default", permissionMode: "default", ...(panelActive ? { panelActive } : {}), ...(panelOpen !== undefined ? { panelOpen } : {}) })
  await layouts.openSetup("tab-1", "watcher.watch")
  const shown = () => {
    const found = layout("tab-1")!
    return [found.sidebar!, ...found.panels, ...found.cards].map((view) => textOf("watcher", view.root)).join(", ")
  }
  const settle = (expected: string) => until(() => shown() === expected).then(() => expect(shown()).toBe(expected))

  await settle("side off, one off, two off, card off")
  screen.active = tab("tab-1", "watcher.two", true)
  layouts.sendVisible()
  await settle("side on, one off, two on, card on")

  screen.active = tab("tab-1", "watcher.two", false)
  layouts.sendVisible()
  await settle("side on, one off, two off, card on")

  screen.active = tab("tab-1", "watcher.one", true)
  layouts.sendVisible()
  layouts.windowFocus(false)
  await settle("side off, one off, two off, card off")
  layouts.windowFocus(true)
  await settle("side on, one on, two off, card on")

  screen.active = tab("tab-2")
  layouts.sendVisible()
  await settle("side off, one off, two off, card off")
  plugins.stop()
}, 20_000)

const FOLLOWER = `
import { definePlugin, Text } from "@comet/plugin"

export default definePlugin((comet) => {
  comet.card("thread", { title: "Thread", view: (ctx) => <Text>{ctx.thread() ?? "none"}</Text> })
})
`

test("tells a card which of its plugin's threads the tab shows, from its first draw and as the tab moves", async () => {
  installPlugin("follower", FOLLOWER)
  turnOn({ everywhere: ["follower"] })
  const { plugins, layouts, layout, textOf, showThread } = harness()
  showThread("tab-1", "follower.conv-1")
  await layouts.send("tab-1")
  const shown = () => textOf("follower", layout("tab-1")!.cards[0]!.root)
  const settle = (expected: string) => until(() => shown() === expected).then(() => expect(shown()).toBe(expected))

  await settle("conv-1")
  showThread("tab-1", "follower.conv-2")
  await settle("conv-2")
  showThread("tab-1", "other.conv-3")
  await settle("none")
  showThread("tab-1", undefined)
  showThread("tab-1", "follower.conv-1")
  await settle("conv-1")
  plugins.stop()
}, 20_000)

test("keeps views visible while any connected client is focused, then hides when the last focused client leaves", async () => {
  installPlugin("watcher", WATCHER)
  turnOn({ everywhere: ["watcher"] })
  const { plugins, layouts, layout, textOf, screen } = harness()
  screen.active = { id: "tab-1", title: "tab-1", project: "/p", terminals: [], agent: "claude", model: "default", permissionMode: "default", panelActive: "watcher.one", panelOpen: true }
  await layouts.openSetup("tab-1", "watcher.watch")
  const shown = () => {
    const found = layout("tab-1")!
    return [found.sidebar!, ...found.panels, ...found.cards].map((view) => textOf("watcher", view.root)).join(", ")
  }
  const settle = (expected: string) => until(() => shown() === expected).then(() => expect(shown()).toBe(expected))

  const clientA = {}
  const clientB = {}
  layouts.setClientFocus(clientA, true)
  layouts.setClientFocus(clientB, false)
  await settle("side on, one on, two off, card on")

  layouts.forgetClient(clientA)
  await settle("side off, one off, two off, card off")

  layouts.forgetClient(clientB)
  await settle("side on, one on, two off, card on")
  plugins.stop()
}, 20_000)

test("keeps the views of two tabs that two clients show visible together, and hides only a leaving client's tab", async () => {
  installPlugin("watcher", WATCHER)
  turnOn({ everywhere: ["watcher"] })
  const { plugins, layouts, layout, textOf } = harness()
  await layouts.openSetup("tab-1", "watcher.watch")
  await layouts.openSetup("tab-2", "watcher.watch")
  const shown = (tabId: string) => {
    const found = layout(tabId)!
    return [found.sidebar!, ...found.panels, ...found.cards].map((view) => textOf("watcher", view.root)).join(", ")
  }
  const settle = (tabId: string, expected: string) => until(() => shown(tabId) === expected).then(() => expect(shown(tabId)).toBe(expected))

  const phone = {}
  const tablet = {}
  layouts.setClientFocus(phone, true)
  layouts.setClientFocus(tablet, true)
  layouts.setClientVisible(phone, "tab-1", ["watcher.side", "watcher.one", "watcher.gone"])
  layouts.setClientVisible(tablet, "tab-2", ["watcher.two", "watcher.card"])
  await settle("tab-1", "side on, one on, two off, card off")
  await settle("tab-2", "side off, one off, two on, card on")

  layouts.forgetClient(phone)
  await settle("tab-1", "side off, one off, two off, card off")
  await settle("tab-2", "side off, one off, two on, card on")
  plugins.stop()
}, 20_000)
