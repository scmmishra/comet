import { expect, test } from "bun:test"
import { panelInstanceId, type CoreMessage, type PluginContributions } from "@comet/protocol"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, until, useTempHome } from "../test-support"
import { harness, installPlugin, turnOn } from "./test-plugins"

useTempHome()

/** The last answer of a call that tells more than once. */
async function last<T>(call: (tell: (value: T) => void) => Promise<void>) {
  let value: T | undefined
  await call((told) => (value = told))
  return value
}

const COUNTER = `
import { definePlugin, Button, Stack, Text } from "@comet/plugin"
import { createSignal } from "solid-js"

export default definePlugin((comet) => {
  const [count, setCount] = createSignal(0)
  comet.panel("main", {
    title: "Counter",
    view: (ctx) => (
      <Stack>
        <Text>Count {count()}</Text>
        <Button label="Bump" onClick={() => { setCount(count() + 1); ctx.openThread({ key: "k" + count(), title: "Thread " + count(), prompt: "Start " + count() }) }} />
      </Stack>
    ),
  })
})
`

const INBOX = `
import { definePlugin, Item, List, Text } from "@comet/plugin"

export default definePlugin((comet) => {
  comet.sidebar("list", {
    title: "Inbox",
    view: (ctx) => (
      <List>
        <Item title="One" selected={ctx.isOpen("inbox.item", { id: 1 })} onSelect={() => ctx.open("inbox.item", { id: 1 })} />
      </List>
    ),
  })
  comet.panel("item", { title: (params) => "Item " + params.id, params: ["id"], view: (ctx) => <Text>Item {String(ctx.params.id)}</Text> })
  comet.card("count", { title: "Count", view: () => <Text>1 open</Text> })
  comet.setup("triage", { title: "Triage", sidebar: "inbox.list", hideCards: ["other.card"] })
  comet.command("refresh", { title: "Refresh", input: "Query", run: (ctx, input) => ctx.toast("refreshed " + input) })
})
`

test("offers only the plugins on in a project, and lets the palette start what needs no parameters", async () => {
  installPlugin("counter", COUNTER)
  installPlugin("inbox", INBOX)
  const here = tempFolder("here")
  turnOn({ everywhere: ["counter"], projects: { [here]: ["inbox"] } })
  const { plugins, offers } = harness()

  const there = await offers(tempFolder("there"))
  expect(there.panels.map((panel) => panel.id)).toEqual(["counter.main"])
  expect(there.sidebars).toEqual([])

  const offered = await offers(here)
  expect(offered.panels.map((panel) => panel.id)).toEqual(["counter.main", "inbox.item"])
  expect(offered.sidebars).toEqual([{ id: "inbox.list", title: "Inbox" }])
  expect(offered.cards).toEqual([{ id: "inbox.count", title: "Count" }])
  expect(offered.setups).toEqual([{ id: "inbox.triage", title: "Triage", sidebar: "inbox.list", panels: [], hiddenCards: ["other.card"] }])
  await expect(plugins.find(tempFolder("there"), "setups", "inbox.triage")).rejects.toThrow("No plugin on in this project")
  await expect(plugins.find(tempFolder("there"), "panels", "inbox.item")).rejects.toThrow("No plugin on in this project offers inbox.item.")
  await expect(plugins.event("nobody", 1, [])).rejects.toThrow("The plugin nobody is not running.")

  expect(await last((tell) => plugins.contributions(here, tell))).toEqual({
    panels: [{ id: "counter.main", title: "Counter" }],
    setups: [{ id: "inbox.triage", title: "Triage" }],
    commands: [{ id: "inbox.refresh", title: "Refresh", input: "Query" }],
  })
  plugins.stop()
}, 20_000)

test("draws a panel as operations, runs its handlers, and opens threads under keys the plugin owns", async () => {
  installPlugin("counter", COUNTER)
  turnOn({ everywhere: ["counter"] })
  const { plugins, layouts, layout, textOf, handler, threads } = harness()
  await layouts.openPanel("tab-1", "counter.main")
  const view = layout("tab-1")!.panels[0]!
  expect(view).toMatchObject({ id: "counter.main", title: "Counter", plugin: "counter" })
  await until(() => textOf("counter", view.root).startsWith("Count 0"))

  await plugins.event("counter", handler("counter", "button", "onClick")!, [])
  await until(() => threads.length > 0)
  expect(threads).toEqual([{ tabId: "tab-1", key: "counter.k1", title: "Thread 1", prompt: "Start 1" }])
  await until(() => textOf("counter", view.root).startsWith("Count 1"))

  await layouts.send("tab-1")
  expect(layout("tab-1")!.panels[0]!.root).toBe(view.root)
  plugins.stop()
}, 20_000)

test("opens a panel instance per set of parameters, and tells views which ones are open", async () => {
  installPlugin("inbox", INBOX)
  turnOn({ everywhere: ["inbox"] })
  const { plugins, layouts, layout, nodes, handler, textOf } = harness()
  await layouts.openSetup("tab-1", "inbox.triage")
  const item = () => Object.values(nodes.inbox!).find((node) => node.type === "item")!
  await until(() => !!nodes.inbox && Object.values(nodes.inbox).some((node) => node.type === "item"))
  expect(item().props.selected).toBe(false)

  await plugins.event("inbox", handler("inbox", "item", "onSelect")!, [])
  const id = panelInstanceId("inbox.item", { id: 1 })
  await until(() => layout("tab-1")?.panels.some((panel) => panel.id === id) ?? false)
  await until(() => item().props.selected === true)
  const panel = layout("tab-1")!.panels.find((found) => found.id === id)!
  expect(panel.title).toBe("Item 1")
  expect(textOf("inbox", panel.root)).toBe("Item 1")
  plugins.stop()
}, 20_000)

const LABEL = `
import { definePlugin, Button, Text } from "@comet/plugin"
import { createSignal, Show } from "solid-js"

const ITEMS = [{ id: 1001, status: "open" }, { id: 1002, status: "pending" }]

export default definePlugin((comet) => {
  const [open, setOpen] = createSignal(ITEMS[0])
  comet.panel("main", {
    title: "Label",
    view: () => (
      <Show when={open()}>
        {(item) => <Text>#{item().id} · {item().status} · sample<Button label="Next" onClick={() => setOpen(ITEMS[1])} /></Text>}
      </Show>
    ),
  })
})
`

test("keeps text in order when the values inside it change, in the app's copy and in a later resend", async () => {
  installPlugin("label", LABEL)
  turnOn({ everywhere: ["label"] })
  const { plugins, layouts, layout, nodes, textOf, handler } = harness()
  await layouts.openPanel("tab-1", "label.main")
  const { root } = layout("tab-1")!.panels[0]!
  await until(() => textOf("label", root).startsWith("#1001"))
  await plugins.event("label", handler("label", "button", "onClick")!, [])
  await until(() => textOf("label", root).startsWith("#1002"))
  expect(textOf("label", root)).toBe("#1002 · pending · sample")
  nodes.label = { 9999: { id: 9999, type: "text", props: {}, text: "stale" } as never }
  plugins.resend()
  await until(() => textOf("label", root) !== "")
  expect(nodes.label[9999]).toBeUndefined()
  expect(textOf("label", root)).toBe("#1002 · pending · sample")
  const unicast: CoreMessage[] = []
  plugins.resend((message) => void unicast.push(message))
  await until(() => unicast.some((message) => message.type === "plugin.ops" && message.reset))
  expect(unicast.every((message) => message.type === "plugin.ops" && message.reset)).toBe(true)
  plugins.stop()
}, 20_000)

const CONVERSATION = `
import { definePlugin, Button, Messages, Stack } from "@comet/plugin"
import { createStore, reconcile } from "solid-js/store"

const FIRST = { id: "1", text: "Hello", at: 0, kind: "message", incoming: true }
const REPLY = { id: "2", text: "Hi", at: 1, kind: "message", incoming: false }

export default definePlugin((comet) => {
  const [thread, setThread] = createStore({ messages: [FIRST] })
  comet.panel("main", {
    title: "Conversation",
    view: () => (
      <Stack>
        <Messages items={thread.messages} />
        <Button label="Read" onClick={() => setThread("messages", reconcile([FIRST, REPLY], { key: "id" }))} />
      </Stack>
    ),
  })
})
`

test("sends a prop again when a store changes it in place", async () => {
  installPlugin("conversation", CONVERSATION)
  turnOn({ everywhere: ["conversation"] })
  const { plugins, layouts, nodes, handler } = harness()
  await layouts.openPanel("tab-1", "conversation.main")
  const items = () => Object.values(nodes.conversation ?? {}).find((node) => node.type === "messages")?.props.items as { text: string }[] | undefined
  await until(() => items()?.length === 1)
  await plugins.event("conversation", handler("conversation", "button", "onClick")!, [])
  await until(() => items()?.length === 2)
  expect(items()!.map((message) => message.text)).toEqual(["Hello", "Hi"])
  plugins.stop()
}, 20_000)

test("a plugin that is on but not installed is left out, reported once, and named as the cause", async () => {
  turnOn({ everywhere: ["missing"] })
  const { plugins, offers, project, errors } = harness()
  expect((await offers(project)).panels).toEqual([])
  await offers(project)
  expect(errors().filter((error) => error.includes("found no plugin"))).toHaveLength(1)
  await expect(plugins.find(project, "panels", "missing.main")).rejects.toThrow("found no plugin")
  plugins.stop()
})

test("refuses a plugin whose manifest names another plugin or needs another plugin API", async () => {
  const source = `import { definePlugin } from "@comet/plugin"\nexport default definePlugin((comet) => comet.panel("main", { title: "Main", view: () => null }))\n`
  installPlugin("renamed", source)
  installPlugin("future", source)
  installPlugin("fits", source)
  const manifest = (name: string, api: string) => JSON.stringify({ name: `comet-plugin-${name}`, comet: { name, api } })
  writeFileSync(join(process.env.COMET_HOME!, "plugins", "renamed", "package.json"), manifest("other", "*"))
  writeFileSync(join(process.env.COMET_HOME!, "plugins", "future", "package.json"), manifest("future", "^99.0.0"))
  writeFileSync(join(process.env.COMET_HOME!, "plugins", "fits", "package.json"), manifest("fits", "^0.2.0"))
  turnOn({ everywhere: ["renamed", "future", "fits"] })
  const { plugins, offers, project, errors } = harness()
  expect((await offers(project)).panels.map((panel) => panel.id)).toEqual(["fits.main"])
  expect(errors().some((error) => error.includes("is named other, not renamed"))).toBe(true)
  expect(errors().some((error) => error.includes("needs Comet's plugin API ^99.0.0"))).toBe(true)
  plugins.stop()
}, 20_000)

test("refuses a plugin that registers late, or registers one name twice", async () => {
  installPlugin("late", `
import { definePlugin } from "@comet/plugin"
export default definePlugin((comet) => { setTimeout(() => comet.panel("main", { title: "Late", view: () => null })) })
`)
  installPlugin("twice", `
import { definePlugin, Text } from "@comet/plugin"
export default definePlugin((comet) => {
  comet.sidebar("inbox", { title: "Inbox", view: () => <Text>a</Text> })
  comet.card("inbox", { title: "Inbox", view: () => <Text>b</Text> })
})
`)
  turnOn({ everywhere: ["late", "twice"] })
  const { plugins, offers, project, errors } = harness()
  await offers(project)
  await until(() => errors().length >= 2)
  expect(errors().some((error) => error.includes("while setup runs"))).toBe(true)
  expect(errors().some((error) => error.includes("two things named inbox"))).toBe(true)
  plugins.stop()
}, 20_000)

test("a plugin that stops loses its views in every tab, is reported once, and stays off", async () => {
  installPlugin("crash", `
import { definePlugin, Button } from "@comet/plugin"
export default definePlugin((comet) => {
  comet.card("status", { title: "Status", view: () => <Button label="Break" onClick={() => setTimeout(() => { throw new Error("boom") })} /> })
})
`)
  turnOn({ everywhere: ["crash"] })
  const { plugins, layouts, layout, nodes, handler, errors } = harness()
  await layouts.send("tab-1")
  await layouts.send("tab-2")
  expect(layout("tab-1")!.cards.map((card) => card.id)).toEqual(["crash.status"])
  await until(() => handler("crash", "button", "onClick") !== undefined)

  await plugins.event("crash", handler("crash", "button", "onClick")!, [])
  await until(() => layout("tab-1")!.cards.length === 0 && layout("tab-2")!.cards.length === 0)
  expect(Object.keys(nodes.crash ?? {})).toEqual([])
  expect(errors().filter((error) => error.includes("crash plugin stopped"))).toHaveLength(1)
  await layouts.send("tab-1")
  expect(layout("tab-1")!.cards).toEqual([])
  plugins.stop()
}, 20_000)

test("lists setups across projects, the active project's first, and a setup on everywhere once", async () => {
  installPlugin("inbox", INBOX)
  installPlugin("comet", `
import { definePlugin } from "@comet/plugin"
export default definePlugin((comet) => { comet.setup("focus", { title: "Focus" }) })
`)
  const here = tempFolder("here")
  installPlugin("elsewhere", `
import { definePlugin } from "@comet/plugin"
export default definePlugin((comet) => { comet.setup("gone", { title: "Gone" }) })
`)
  const there = tempFolder("there")
  turnOn({ everywhere: ["comet"], projects: { [here]: ["inbox"], [join(there, "missing")]: ["inbox", "elsewhere"] } })
  const { plugins } = harness()
  expect(await last((tell) => plugins.setups(there, tell))).toEqual([
    { project: there, id: "comet.focus", title: "Focus" },
    { project: here, id: "inbox.triage", title: "Triage", sidebar: "inbox.list" },
  ])
  plugins.stop()
}, 20_000)

const LISTENER = `
import { definePlugin } from "@comet/plugin"

export default definePlugin((comet) => {
  comet.onTurnEnd((turn) => comet.toast(turn.tabId + " " + turn.key + " " + turn.outcome))
  comet.onTurnEnd(() => { throw new Error("handler failed") })
  comet.command("late", { title: "Late", run: () => comet.onTurnEnd(() => {}) })
})
`

test("tells a plugin when a turn ends in a thread it opened, under its own key, and no other plugin", async () => {
  installPlugin("listener", LISTENER)
  installPlugin("counter", COUNTER)
  turnOn({ everywhere: ["listener", "counter"] })
  const { plugins, offers, project, sent, errors } = harness()
  await offers(project)
  const notices = () => sent.flatMap((message) => (message.type === "notice" ? [message.message] : []))

  plugins.turnEnded("tab-1", "listener.cw-conv-7", "interrupted")
  plugins.turnEnded("tab-1", "counter.k1", "done")
  plugins.turnEnded("tab-1", "missing.k1", "done")
  await until(() => notices().length > 0 && errors().length > 0)
  expect(notices()).toEqual(["tab-1 cw-conv-7 interrupted"])
  expect(errors()).toEqual(["Something in the listener plugin failed: handler failed"])

  await plugins.command("tab-1", project, "listener.late")
  await until(() => errors().length > 1)
  expect(errors().at(-1)).toContain("registers onTurnEnd while setup runs")
  plugins.stop()
}, 20_000)

const RUNNER = `
import { definePlugin } from "@comet/plugin"

export default definePlugin((comet) => {
  let controller = new AbortController()
  const ask = (ctx, input) => ctx.run(input, { signal: controller.signal }).then((reply) => ctx.toast("reply " + reply), (error) => ctx.toast("error " + error.message))
  comet.command("ask", { title: "Ask", input: "Prompt", run: ask })
  comet.command("cancel", { title: "Cancel", run: () => { controller.abort(); controller = new AbortController() } })
  comet.command("guide", { title: "Guide", input: "Prompt", run: (ctx, input) => ctx.run(input, { agent: "claude", model: "haiku", schema: { type: "object" }, signal: controller.signal }).then((reply) => ctx.toast("json " + JSON.stringify(reply))) })
})
`

test("runs a plugin's prompt for its tab, and gives the plugin the reply or why there is none", async () => {
  installPlugin("runner", RUNNER)
  turnOn({ everywhere: ["runner"] })
  const { plugins, project, sent, runs } = harness()
  const notices = () => sent.flatMap((message) => (message.type === "notice" ? [message.message] : []))

  await plugins.command("tab-1", project, "runner.ask", "Write a guide.")
  await until(() => runs.length === 1)
  expect(runs[0]).toMatchObject({ tabId: "tab-1", prompt: "Write a guide." })
  runs[0]!.answer("The guide.")
  await until(() => notices().length === 1)
  expect(notices()).toEqual(["reply The guide."])

  await plugins.command("tab-1", project, "runner.ask", "Again.")
  await until(() => runs.length === 2)
  runs[1]!.fail(new Error("The run failed: the agent exited."))
  await until(() => notices().length === 2)
  expect(notices().at(-1)).toBe("error The run failed: the agent exited.")

  await plugins.command("tab-1", project, "runner.guide", "Write a guide.")
  await until(() => runs.length === 3)
  expect(runs[0]!.options).toEqual({})
  expect(runs[2]!.options).toEqual({ agent: "claude", model: "haiku", schema: { type: "object" } })
  runs[2]!.answer({ title: "Guide", stops: [1, 2] })
  await until(() => notices().length === 3)
  expect(notices().at(-1)).toBe('json {"title":"Guide","stops":[1,2]}')
  plugins.stop()
}, 20_000)

test("counts a plugin's run until it ends, and until its plugin stops", async () => {
  installPlugin("runner", RUNNER)
  turnOn({ everywhere: ["runner"] })
  let changes = 0
  const { plugins, project, runs } = harness({ onActiveRunsChanged: () => void changes++ })

  await plugins.command("tab-1", project, "runner.ask", "One.")
  await until(() => runs.length === 1)
  expect(plugins.activeRunCount()).toBe(1)
  expect(changes).toBe(1)
  runs[0]!.answer("Done.")
  await until(() => plugins.activeRunCount() === 0)
  expect(changes).toBe(2)

  await plugins.command("tab-1", project, "runner.ask", "Two.")
  await until(() => runs.length === 2)
  expect(plugins.activeRunCount()).toBe(1)
  expect(changes).toBe(3)
  plugins.stop()
  await until(() => plugins.activeRunCount() === 0)
  expect(changes).toBe(4)
  expect(runs[1]!.closed).toBe(true)
}, 20_000)

test("stops a run when its plugin aborts it or its tab closes, and ends a stopping plugin's runs", async () => {
  installPlugin("runner", RUNNER)
  turnOn({ everywhere: ["runner"] })
  const { plugins, project, sent, runs, reload } = harness()
  const notices = () => sent.flatMap((message) => (message.type === "notice" ? [message.message] : []))

  await plugins.command("tab-1", project, "runner.ask", "One.")
  await until(() => runs.length === 1)
  await plugins.command("tab-1", project, "runner.cancel")
  await until(() => notices().length === 1)
  expect(runs[0]!.stopped).toBe(true)
  expect(notices()).toEqual(["error The run was stopped before it finished."])

  await plugins.command("tab-1", project, "runner.ask", "Two.")
  await plugins.command("tab-2", project, "runner.ask", "Three.")
  await until(() => runs.length === 3)
  plugins.dropTab("tab-2")
  await until(() => runs[2]!.stopped)
  expect(runs[1]!.stopped).toBe(false)

  await reload()
  expect(runs[1]!.closed).toBe(true)

  await plugins.command("tab-1", project, "runner.ask", "Four.")
  await until(() => runs.length === 4)
  plugins.stop()
  await until(() => runs[3]!.closed)
}, 20_000)

test("closes the runs that work in a folder that goes, also of a tab that has left it", async () => {
  installPlugin("runner", RUNNER)
  turnOn({ everywhere: ["runner"] })
  const { plugins, project, folders, runs } = harness()
  Object.assign(folders, { "tab-1": join(project, "app"), "tab-2": tempFolder("other") })
  mkdirSync(folders["tab-1"]!)
  for (const tabId of ["tab-1", "tab-2"]) await plugins.command(tabId, project, "runner.ask", "Go.")
  await until(() => runs.length === 2)
  folders["tab-1"] = "/elsewhere"
  plugins.closeRunsIn(project)
  await until(() => plugins.activeRunCount() === 1)
  expect(runs.map((run) => [run.tabId, run.closed]).sort()).toEqual([["tab-1", true], ["tab-2", false]])
  plugins.stop()
}, 20_000)

const ENVIRONMENT = `
import { definePlugin, Text } from "@comet/plugin"

export default definePlugin((comet) => {
  comet.card("env", { title: "Env", view: () => <Text>{process.env.COMET_TEST_TOOL ?? "missing"}</Text> })
})
`

test("starts a plugin with the environment the core set, such as the login shell's PATH", async () => {
  process.env.COMET_TEST_TOOL = "found"
  installPlugin("environment", ENVIRONMENT)
  turnOn({ everywhere: ["environment"] })
  const { plugins, layouts, layout, textOf } = harness()
  await layouts.send("tab-1")
  const shown = () => {
    const card = layout("tab-1")?.cards[0]
    return card ? textOf("environment", card.root) : ""
  }
  await until(() => shown() !== "")
  expect(shown()).toBe("found")
  delete process.env.COMET_TEST_TOOL
  plugins.stop()
}, 20_000)

test("a reload starts each plugin again from its files, and gives one that failed another try", async () => {
  const card = (words: string, more = "") => `
import { definePlugin, Text } from "@comet/plugin"
export default definePlugin((comet) => {
  comet.card("status", { title: "Status", view: () => <Text>${words}${more}</Text> })
})
`
  installPlugin("edited", card("Before", "<Text></Text><Text></Text>"))
  installPlugin("broken", `export default 42`)
  turnOn({ everywhere: ["edited", "broken"] })
  const { plugins, reload, layouts, layout, nodes, textOf, errors } = harness()
  await layouts.send("tab-1")
  const drawn = () => layout("tab-1")!.cards.map((found) => textOf(found.plugin, found.root))
  await until(() => drawn().join() === "Before")
  expect(errors().filter((error) => error.includes("broken plugin could not start"))).toHaveLength(1)

  installPlugin("edited", card("After"))
  installPlugin("broken", card("Fixed"))
  await reload()
  await until(() => drawn().join() === "After,Fixed")
  expect(Object.keys(nodes.edited!)).toHaveLength(3)
  plugins.stop()
}, 20_000)

test("a setup that names a view without its plugin stops the plugin, and says why", async () => {
  installPlugin("loose", `
import { definePlugin, Text } from "@comet/plugin"
export default definePlugin((comet) => {
  comet.sidebar("notes", { title: "Notes", view: () => <Text>Notes</Text> })
  comet.setup("comet", { title: "Comet", sidebar: "notes" })
})
`)
  turnOn({ everywhere: ["loose"] })
  const { plugins, project, errors } = harness()
  expect(await last((tell) => plugins.setups(project, tell))).toEqual([])
  await until(() => errors().some((error) => error.includes("loose plugin could not start")))
  expect(errors().find((error) => error.includes("loose plugin"))).toContain("Plugin views are named <plugin>.<name>, not notes.")
  plugins.stop()
}, 20_000)

test("fails a plugin worker that exceeds startup timeout", async () => {
  installPlugin("slowboot", `
setInterval(() => {}, 1000)
await new Promise(() => {})
export default {}
`)
  turnOn({ everywhere: ["slowboot"] })
  const { plugins, offers, project, errors } = harness({ startTimeoutMs: 100 })
  expect((await offers(project)).panels).toEqual([])
  await until(() => errors().some((error) => error.includes("took too long to start")))
  plugins.stop()
}, 20_000)

test("times out a slow plugin show call without hanging the layout", async () => {
  installPlugin("slowshow", `
import { definePlugin } from "@comet/plugin"
export default definePlugin((comet) => {
  comet.card("slow", { title: "Slow", view: () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350); return null } })
})
`)
  turnOn({ everywhere: ["slowshow"] })
  const { plugins, layouts, layout, errors } = harness({ showTimeoutMs: 80 })
  await layouts.send("tab-1")
  expect(layout("tab-1")!.cards).toEqual([])
  expect(errors().some((error) => error.includes("took too long to draw its views"))).toBe(true)
  plugins.stop()
}, 20_000)

const blocks = (ms: number) => `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms})`
const HANGS = `setInterval(() => {}, 1000)\nawait new Promise(() => {})\nexport default {}`

test("a plugin that hangs as it starts holds up no command, panel or list of the others", async () => {
  installPlugin("counter", COUNTER)
  installPlugin("inbox", INBOX)
  installPlugin("hangs", HANGS)
  turnOn({ everywhere: ["hangs", "counter", "inbox"] })
  const { plugins, layouts, project, sent, errors } = harness()
  plugins.offers(project)
  await plugins.command("tab-1", project, "inbox.refresh", "now")
  void layouts.openPanel("tab-1", "counter.main")
  await until(() => sent.some((message) => message.type === "notice" && message.message === "refreshed now"))
  await until(() => sent.some((message) => message.type === "panel.show"))
  // Only now have both started for sure. A list asked for sooner may come in parts on a slow machine.
  const offered: PluginContributions[] = [], setups: string[][] = []
  void plugins.contributions(project, (value) => offered.push(value))
  void plugins.setups(project, (value) => setups.push(value.map((setup) => setup.id)))
  await until(() => offered.length > 0 && setups.length > 0)
  expect(offered.map((value) => [value.panels.map((panel) => panel.id), value.commands.map((command) => command.id)])).toEqual([[["counter.main"], ["inbox.refresh"]]])
  expect(setups).toEqual([["inbox.triage"]])
  expect(errors()).toEqual([])
  plugins.stop()
}, 20_000)

test("a list tells more once a late plugin has started, and nothing when one fails", async () => {
  installPlugin("counter", COUNTER)
  const gates = tempFolder("gates")
  const open = (gate: string) => writeFileSync(join(gates, gate), "")
  const waitsFor = (gate: string) => `import { existsSync } from "node:fs"\nwhile (!existsSync(${JSON.stringify(join(gates, gate))})) await Bun.sleep(5)`
  installPlugin("late", `${waitsFor("late")}\n${INBOX}`)
  installPlugin("fails", `${waitsFor("fails")}\nexport default 42`)
  turnOn({ everywhere: ["counter", "late", "fails"] })
  const { plugins, project, errors } = harness()
  await plugins.find(project, "panels", "counter.main")
  const offered: PluginContributions[] = []
  const done = plugins.contributions(project, (value) => offered.push(value))
  await until(() => offered.length === 1)
  open("late")
  await until(() => offered.length === 2)
  open("fails")
  await done
  expect(errors().some((error) => error.includes("fails plugin could not start"))).toBe(true)
  expect(offered.map((value) => [...value.panels, ...value.commands].map((entry) => entry.id))).toEqual([["counter.main"], ["counter.main", "late.refresh"]])
  plugins.stop()
}, 20_000)

test("a plugin may wait for something as its module loads", async () => {
  installPlugin("waits", `await Bun.sleep(300)\n${INBOX}`)
  turnOn({ everywhere: ["waits"] })
  const { plugins, offers, project, errors } = harness({ startTimeoutMs: 2_000 })
  expect((await offers(project)).cards.map((card) => card.id)).toEqual(["waits.count"])
  expect(errors()).toEqual([])
  plugins.stop()
}, 20_000)

test("a busy plugin with no view in a tab does not hold the tab's layout", async () => {
  installPlugin("counter", COUNTER)
  installPlugin("busy", `
import { definePlugin } from "@comet/plugin"
export default definePlugin((comet) => comet.command("work", { title: "Work", run: () => { ${blocks(1_500)} } }))
`)
  turnOn({ everywhere: ["counter", "busy"] })
  const { plugins, project, layouts, layout } = harness()
  await layouts.openPanel("tab-1", "counter.main")
  await plugins.command("tab-1", project, "busy.work")
  const from = performance.now()
  await layouts.closePanel("tab-1", "counter.main")
  await layouts.openPanel("tab-1", "counter.main")
  expect(layout("tab-1")!.panels).toHaveLength(1)
  expect(performance.now() - from).toBeLessThan(1_000)
  plugins.stop()
}, 20_000)

test("cleans up when a plugin worker exits silently", async () => {
  installPlugin("silentexit", `
import { definePlugin, Button } from "@comet/plugin"
export default definePlugin((comet) => {
  comet.card("status", { title: "Status", view: () => <Button label="Bye" onClick={() => setTimeout(() => self.close(), 10)} /> })
})
`)
  turnOn({ everywhere: ["silentexit"] })
  const { plugins, layouts, layout, nodes, handler, errors } = harness()
  await layouts.send("tab-1")
  expect(layout("tab-1")!.cards.map((card) => card.id)).toEqual(["silentexit.status"])
  await until(() => handler("silentexit", "button", "onClick") !== undefined)

  await plugins.event("silentexit", handler("silentexit", "button", "onClick")!, [])
  await until(() => layout("tab-1")!.cards.length === 0)
  expect(Object.keys(nodes.silentexit ?? {})).toEqual([])
  expect(errors().some((error) => error.includes("silentexit plugin stopped"))).toBe(true)
  plugins.stop()
}, 20_000)

const STARTS = (more = "") => `
import { definePlugin } from "@comet/plugin"
import { appendFileSync } from "node:fs"
export default definePlugin((comet) => { appendFileSync(process.env.COMET_TEST_STARTS, "start\\n"); ${more} })
`

test("an install starts again only the plugins it changed, and the runs and views of the others go on", async () => {
  installPlugin("counter", COUNTER)
  installPlugin("runner", RUNNER)
  installPlugin("edited", INBOX)
  installPlugin("gone", INBOX)
  installPlugin("fixed", "export default 42")
  installPlugin("broken", "export default 42")
  turnOn({ everywhere: ["counter", "runner", "edited", "gone", "fixed", "broken"] })
  const { plugins, project, layouts, layout, sent, runs, textOf, handler, installChanged, errors } = harness()
  await layouts.openPanel("tab-1", "counter.main")
  const count = () => textOf("counter", layout("tab-1")!.panels[0]!.root)
  await until(() => count().startsWith("Count 0"))
  await plugins.event("counter", handler("counter", "button", "onClick")!, [])
  await until(() => count().startsWith("Count 1"))
  await plugins.command("tab-1", project, "runner.ask", "Go.")
  await until(() => runs.length === 1)
  expect(layout("tab-1")!.cards.map((card) => card.id)).toEqual(["edited.count", "gone.count"])

  sent.length = 0
  installPlugin("edited", INBOX.replace("1 open", "2 open"))
  installPlugin("fixed", INBOX)
  rmSync(join(process.env.COMET_HOME!, "plugins", "gone"), { recursive: true })
  await installChanged()
  expect(layout("tab-1")!.cards.map((card) => card.id)).toEqual(["edited.count", "fixed.count"])
  await until(() => textOf("edited", layout("tab-1")!.cards[0]!.root) === "2 open")
  expect(new Set(sent.flatMap((message) => (message.type === "plugin.ops" && message.reset ? [message.plugin] : [])))).toEqual(new Set(["edited", "gone"]))
  expect([count(), runs[0]!.closed]).toEqual(["Count 1", false])
  expect(errors().filter((error) => !error.includes("gone"))).toEqual([])
  plugins.stop()
}, 20_000)

test("a plugin that failed with the files it has now stays failed when another one is installed", async () => {
  process.env.COMET_TEST_STARTS = join(tempFolder("starts"), "log")
  installPlugin("throws", STARTS(`throw new Error("no key")`))
  turnOn({ everywhere: ["throws"] })
  const { plugins, offers, project, errors, installChanged } = harness()
  await offers(project)
  installPlugin("counter", COUNTER)
  await installChanged()
  await offers(project)
  expect([errors().length, readFileSync(process.env.COMET_TEST_STARTS, "utf8")]).toEqual([1, "start\n"])
  plugins.stop()
}, 20_000)

test("a plugin that failed before it was built stays failed until a file of its own changes", async () => {
  const folder = (name: string) => join(process.env.COMET_HOME!, "plugins", name)
  installPlugin("syntax", `import { label } from "./label"\nexport const used = label\n${INBOX}`)
  writeFileSync(join(folder("syntax"), "label.ts"), "export const label = (")
  installPlugin("newer", INBOX)
  writeFileSync(join(folder("newer"), "package.json"), JSON.stringify({ name: "comet-newer", version: "1.0.0", comet: { name: "newer", api: ">=99" } }))
  turnOn({ everywhere: ["syntax", "newer", "missing"] })
  const { plugins, offers, project, errors, installChanged } = harness()
  await offers(project)
  const failed = () => errors().map((error) => error.split(" ")[1]).sort()
  expect(failed()).toEqual(["missing", "newer", "syntax"])
  installPlugin("counter", COUNTER)
  await installChanged()
  await offers(project)
  expect(failed()).toEqual(["missing", "newer", "syntax"])

  writeFileSync(join(folder("syntax"), "label.ts"), `export const label = "Inbox"`)
  writeFileSync(join(folder("newer"), "package.json"), JSON.stringify({ name: "comet-newer", version: "1.0.1", comet: { name: "newer", api: "*" } }))
  installPlugin("missing", INBOX)
  await installChanged()
  expect((await offers(project)).cards.map((card) => card.id)).toEqual(["syntax.count", "newer.count", "missing.count"])
  expect(failed()).toHaveLength(3)
  plugins.stop()
}, 20_000)

test("a reload while a plugin is built starts it once, and one that turns it off does not start it", async () => {
  process.env.COMET_TEST_STARTS = join(tempFolder("starts"), "log")
  installPlugin("starts", STARTS(`comet.card("main", { title: "Main", view: () => null })`))
  turnOn({ everywhere: ["starts"] })
  const { plugins, offers, project, reload, configChanged } = harness()
  const first = offers(project)
  await reload()
  expect((await first).cards.map((card) => card.id)).toEqual(["starts.main"])
  expect(readFileSync(process.env.COMET_TEST_STARTS, "utf8")).toBe("start\n")

  await reload()
  const last = offers(project)
  turnOn({})
  await configChanged()
  expect((await last).cards).toEqual([])
  expect(readFileSync(process.env.COMET_TEST_STARTS, "utf8")).toBe("start\n")
  plugins.stop()
}, 20_000)

test("configChanged stops only disabled plugins and keeps enabled workers alive", async () => {
  installPlugin("counter", COUNTER)
  installPlugin("inbox", INBOX)
  turnOn({ everywhere: ["counter", "inbox"] })
  const { plugins, layouts, layout, textOf, handler, configChanged } = harness()
  await layouts.openPanel("tab-1", "counter.main")
  const view = layout("tab-1")!.panels[0]!
  await until(() => textOf("counter", view.root).startsWith("Count 0"))

  await plugins.event("counter", handler("counter", "button", "onClick")!, [])
  await until(() => textOf("counter", view.root).startsWith("Count 1"))

  turnOn({ everywhere: ["counter"] })
  await configChanged()
  expect(layout("tab-1")!.cards).toEqual([])
  expect(textOf("counter", layout("tab-1")!.panels[0]!.root)).toBe("Count 1")
  plugins.stop()
}, 20_000)
