import { panelInstanceId, splitContributionId, type PanelParams, type PluginLayout, type PluginSettingValue, type UiOp, type UiValue } from "@comet/protocol"
import { basename } from "node:path"
import { createRoot as solidRoot, createSignal, type Accessor, type JSX, type Setter } from "solid-js"
import type { Comet, PanelContext, PanelOptions, PluginDefinition, RunOptions, SetupOptions, TabContext, TurnEnd, TurnOutcome, ViewContext } from "./index"
import { callHandler, createRoot, createComponent, dispose, onOps, render, snapshot, type PluginNode } from "./renderer"

export type ViewKind = "sidebar" | "panel" | "card"

/** A setup: a titled layout for a new tab. */
interface SetupLayout extends PluginLayout {
  readonly title: string
}

/** What a plugin registered, by kind. Names are the plugin's own, without its prefix. */
export interface Offers {
  readonly sidebars: readonly { readonly name: string; readonly title: string }[]
  /** `title` is absent for a panel whose title is made from parameters it needs. */
  readonly panels: readonly { readonly name: string; readonly params: readonly string[]; readonly single: boolean; readonly title?: string }[]
  readonly cards: readonly { readonly name: string; readonly title: string }[]
  readonly setups: readonly ({ readonly name: string } & SetupLayout)[]
  readonly commands: readonly { readonly name: string; readonly title: string; readonly input?: string }[]
}

/** One view a tab shows. `key` is a panel's instance id, else the view's full name. */
export interface ViewRequest {
  readonly key: string
  readonly kind: ViewKind
  readonly name: string
  readonly params?: PanelParams
}

/** A view as drawn, or why it could not be. */
export type ViewResult = { readonly key: string; readonly root: number; readonly title: string } | { readonly key: string; readonly error: string }

/** Messages from the core to a plugin's worker. */
export type ToPlugin =
  /** The first message: the plugin's settings. Setup runs once it arrives, so setup can read them. */
  | { readonly type: "init"; readonly settings: Readonly<Record<string, PluginSettingValue>> }
  /** The user changed the plugin's settings. These are all of them, as they are now. */
  | { readonly type: "settings"; readonly settings: Readonly<Record<string, PluginSettingValue>> }
  /**
   * Every view of this plugin a tab shows, the panel instances open there for `isOpen`, and the key of
   * the plugin's thread the tab shows for `thread`. The worker draws what it lacks and disposes the rest.
   * `seq` pairs the answer with the ask.
   */
  | { readonly type: "show"; readonly seq: number; readonly tabId: string; readonly project: string; readonly views: readonly ViewRequest[]; readonly open: readonly string[]; readonly thread?: string }
  | { readonly type: "command"; readonly tabId: string; readonly project: string; readonly name: string; readonly input?: string }
  /** A tab closed. Its views and state go. */
  | { readonly type: "drop"; readonly tabId: string }
  | { readonly type: "event"; readonly handler: number; readonly args: readonly UiValue[] }
  | { readonly type: "snapshot" }
  /** The views of this plugin on screen, by tab. Each client may show another tab. A tab with none is left out. */
  | { readonly type: "visible"; readonly tabs: Readonly<Record<string, readonly string[]>> }
  /** A tab moved to another thread. `key` is the plugin's own, or absent for a thread the plugin did not open. */
  | { readonly type: "threadShown"; readonly tabId: string; readonly key?: string }
  /** A turn ended in a thread the plugin opened. `key` is the plugin's own, without its prefix. */
  | { readonly type: "turnEnd"; readonly tabId: string; readonly key: string; readonly outcome: TurnOutcome }
  /** A run the plugin started ended, with the agent's reply or why there is none. */
  | { readonly type: "ran"; readonly id: number; readonly reply: unknown }
  | { readonly type: "ran"; readonly id: number; readonly error: string }

/** Messages from a plugin's worker to the core. */
export type FromPlugin =
  /** Setup ran. Nothing else reaches the plugin before it. */
  | { readonly type: "ready"; readonly offers: Offers }
  /** Setup threw, so the plugin cannot run. */
  | { readonly type: "failed"; readonly message: string }
  | { readonly type: "ops"; readonly ops: readonly UiOp[] }
  | { readonly type: "snapshot"; readonly ops: readonly UiOp[] }
  | { readonly type: "shown"; readonly seq: number; readonly views: readonly ViewResult[] }
  | { readonly type: "thread"; readonly tabId: string; readonly key: string; readonly title?: string; readonly prompt?: string }
  | { readonly type: "open"; readonly tabId: string; readonly panel: string; readonly params?: PanelParams }
  /** Runs a prompt on a tab's agent. `id` is the plugin's own, and the answer names it. */
  | { readonly type: "run"; readonly id: number; readonly tabId: string; readonly prompt: string; readonly options: RunChoice }
  | { readonly type: "stopRun"; readonly id: number }
  | { readonly type: "close"; readonly tabId: string; readonly id: string }
  | { readonly type: "toast"; readonly message: string }
  /** Something the plugin did failed. The core shows it, named after the plugin. */
  | { readonly type: "error"; readonly message: string }

/** What a run runs on, as a plugin chose it: its options without the signal, which stays in the worker. */
export type RunChoice = Omit<RunOptions, "signal"> & { readonly schema?: Readonly<Record<string, unknown>> }

declare const self: Worker

// The plugin's module loads after this one and may wait for something, and a worker drops a message that comes while it has no handler.
const init = new Promise<Readonly<Record<string, PluginSettingValue>>>((resolve) => {
  self.onmessage = (event: MessageEvent<ToPlugin>) => { if (event.data.type === "init") resolve(event.data.settings) }
})

type View = (ctx: ViewContext) => JSX.Element

/** One tab as the plugin sees it: its folder, the panel instances open there, its thread, and the views drawn for it. */
interface Tab {
  project?: string
  readonly open: Accessor<ReadonlySet<string>>
  readonly setOpen: Setter<ReadonlySet<string>>
  /** The key of the plugin's thread the tab shows. */
  readonly thread: Accessor<string | undefined>
  readonly setThread: Setter<string | undefined>
  readonly drawn: Map<string, { readonly root: PluginNode; readonly title: string; readonly dispose: () => void }>
}

/**
 * Runs a plugin inside its worker. Setup runs once and registers the plugin's views. Each view is drawn
 * once per tab, and a panel once per tab and set of parameters. It is kept while the tab shows it, so
 * the app can draw it again at any time.
 */
export function startHost(plugin: PluginDefinition) {
  void init.then((initial) => run(plugin, initial))
}

/** Runs setup with the plugin's settings, reports what it registered, then answers the core. */
function run(plugin: PluginDefinition, initial: Readonly<Record<string, PluginSettingValue>>) {
  const post = (message: FromPlugin) => self.postMessage(message)
  const [settings, setSettings] = solidRoot(() => createSignal(initial))
  onOps((ops) => post({ type: "ops", ops }))

  const sidebars = new Map<string, { title: string; view: View }>()
  const panels = new Map<string, PanelOptions<PanelParams>>()
  const cards = new Map<string, { title: string; view: View }>()
  const setups = new Map<string, SetupOptions>()
  const commands = new Map<string, { title: string; input?: string; run: (ctx: TabContext, input?: string) => void }>()
  const turnEnds: ((turn: TurnEnd) => void | Promise<void>)[] = []
  let registering = true
  // Names are unique across kinds, because a sidebar, a card and a panel without parameters are drawn under their name.
  const names = new Set<string>()
  const register =
    <T>(kind: string, into: Map<string, T>) =>
    (name: string, options: T) => {
      if (!registering) throw new Error(`A plugin registers its ${kind}s while setup runs, not later.`)
      if (names.has(name)) throw new Error(`The plugin registers two things named ${name}.`)
      names.add(name)
      into.set(name, options)
    }
  const comet: Comet = {
    env: process.env,
    settings: { get: (key) => settings()[key] },
    sidebar: register("sidebar", sidebars),
    panel: register("panel", panels) as Comet["panel"],
    card: register("card", cards),
    // A setup may name the views of a plugin that is off in a project, and those are left out. A name
    // with no plugin can never match, so it is refused here, where the plugin's author sees why.
    setup: (name, options) => {
      const named = [options.sidebar, ...(options.panels ?? []).map((open) => (typeof open === "string" ? open : open.panel)), ...(options.hideCards ?? [])]
      for (const id of named) if (id !== undefined) splitContributionId(id)
      register("setup", setups)(name, options)
    },
    command: register("command", commands),
    onTurnEnd: (handler) => {
      if (!registering) throw new Error("A plugin registers onTurnEnd while setup runs, not later.")
      turnEnds.push(handler)
    },
    toast: (message) => post({ type: "toast", message }),
  }
  try {
    solidRoot(() => plugin.setup(comet))
  } catch (error) {
    post({ type: "failed", message: messageOf(error) })
    return
  }
  registering = false

  const tabs = new Map<string, Tab>()
  // The runs that wait for the core's answer, by id.
  const runs = new Map<number, { readonly resolve: (reply: unknown) => void; readonly reject: (error: Error) => void }>()
  let runIds = 0
  const runIn = (tabId: string, prompt: string, { signal, ...options }: RunOptions & Pick<RunChoice, "schema"> = {}) => {
    if (signal?.aborted) return Promise.reject(new Error("The run was stopped before it started."))
    const id = ++runIds
    return new Promise<unknown>((resolve, reject) => {
      runs.set(id, { resolve, reject })
      post({ type: "run", id, tabId, prompt, options })
      signal?.addEventListener("abort", () => post({ type: "stopRun", id }), { once: true })
    })
  }
  const [onScreen, setOnScreen] = solidRoot(() => createSignal<Readonly<Record<string, ReadonlySet<string>>>>({}))
  const tabOf = (tabId: string): Tab => {
    let found = tabs.get(tabId)
    if (!found) {
      const [open, setOpen] = solidRoot(() => createSignal<ReadonlySet<string>>(new Set()))
      const [thread, setThread] = solidRoot(() => createSignal<string | undefined>())
      found = { open, setOpen, thread, setThread, drawn: new Map() }
      tabs.set(tabId, found)
    }
    return found
  }
  const contextFor = (tabId: string, project: string): TabContext => ({
    project: { path: project, name: basename(project) },
    $: Bun.$.cwd(project),
    open: (panel, params) => post({ type: "open", tabId, panel, ...(params ? { params } : {}) }),
    isOpen: (panel, params) => tabOf(tabId).open().has(panelInstanceId(panel, params)),
    openThread: (thread) => post({ type: "thread", tabId, ...thread }),
    run: ((prompt: string, options?: RunOptions) => runIn(tabId, prompt, options)) as TabContext["run"],
    toast: comet.toast,
  })
  const undraw = (tab: Tab, key: string) => {
    const drawn = tab.drawn.get(key)
    if (!drawn) return
    tab.drawn.delete(key)
    drawn.dispose()
    dispose(drawn.root)
  }

  /** Draws one view for a tab, or names the one drawn before. */
  const draw = (tabId: string, project: string, request: ViewRequest): ViewResult => {
    const tab = tabOf(tabId)
    const found = tab.drawn.get(request.key)
    if (found) return { key: request.key, root: found.root.id, title: found.title }
    const ctx: ViewContext = {
      ...contextFor(tabId, project),
      visible: () => onScreen()[tabId]?.has(request.key) ?? false,
      thread: tab.thread,
    }
    let view: () => JSX.Element
    let title: string
    if (request.kind === "panel") {
      const panel = panels.get(request.name)
      if (!panel) return { key: request.key, error: `The plugin has no panel named ${request.name}.` }
      const params = request.params ?? {}
      const panelCtx: PanelContext = { ...ctx, params, close: () => post({ type: "close", tabId, id: request.key }) }
      view = () => panel.view(panelCtx)
      title = typeof panel.title === "string" ? panel.title : panel.title(params)
    } else {
      const registered = (request.kind === "sidebar" ? sidebars : cards).get(request.name)
      if (!registered) return { key: request.key, error: `The plugin has no ${request.kind} named ${request.name}.` }
      view = () => registered.view(ctx)
      title = registered.title
    }
    const root = createRoot()
    try {
      tab.drawn.set(request.key, { root, title, dispose: render(() => createComponent(view as unknown as () => PluginNode, {}), root) })
    } catch (error) {
      dispose(root)
      return { key: request.key, error: messageOf(error) }
    }
    return { key: request.key, root: root.id, title }
  }

  const show = (message: Extract<ToPlugin, { type: "show" }>) => {
    const tab = tabOf(message.tabId)
    // A view keeps the folder it was drawn for, so a tab that moved draws all of its views again.
    const wanted = new Set(tab.project === message.project ? message.views.map((view) => view.key) : [])
    tab.project = message.project
    for (const key of [...tab.drawn.keys()]) if (!wanted.has(key)) undraw(tab, key)
    tab.setOpen(new Set(message.open))
    tab.setThread(message.thread)
    post({ type: "shown", seq: message.seq, views: message.views.map((view) => draw(message.tabId, message.project, view)) })
  }

  post({
    type: "ready",
    offers: {
      sidebars: [...sidebars].map(([name, { title }]) => ({ name, title })),
      panels: [...panels].map(([name, panel]) => {
        const params = [...(panel.params ?? [])]
        const title = typeof panel.title === "string" ? panel.title : params.length ? undefined : panel.title({})
        return { name, params, single: !!panel.single, ...(title !== undefined ? { title } : {}) }
      }),
      cards: [...cards].map(([name, { title }]) => ({ name, title })),
      setups: [...setups].map(([name, setup]) => ({
        name,
        title: setup.title,
        ...(setup.sidebar ? { sidebar: setup.sidebar } : {}),
        panels: (setup.panels ?? []).map((open) => (typeof open === "string" ? { panel: open, params: {} } : { panel: open.panel, params: open.params ?? {} })),
        hiddenCards: [...(setup.hideCards ?? [])],
      })),
      commands: [...commands].map(([name, { title, input }]) => ({ name, title, ...(input ? { input } : {}) })),
    },
  })

  self.onmessage = async (event: MessageEvent<ToPlugin>) => {
    const message = event.data
    try {
      if (message.type === "show") show(message)
      else if (message.type === "command") {
        const command = commands.get(message.name)
        if (!command) throw new Error(`The plugin has no command named ${message.name}.`)
        await command.run(contextFor(message.tabId, message.project), message.input)
      } else if (message.type === "drop") {
        const tab = tabs.get(message.tabId)
        if (!tab) return
        tabs.delete(message.tabId)
        for (const key of [...tab.drawn.keys()]) undraw(tab, key)
      } else if (message.type === "event") await callHandler(message.handler, message.args)
      else if (message.type === "snapshot") post({ type: "snapshot", ops: snapshot() })
      // A tab the plugin has drawn nothing for hears its thread with its first `show`.
      else if (message.type === "threadShown") tabs.get(message.tabId)?.setThread(message.key)
      else if (message.type === "visible") setOnScreen(Object.fromEntries(Object.entries(message.tabs).map(([tabId, keys]) => [tabId, new Set(keys)])))
      else if (message.type === "settings") setSettings(message.settings)
      else if (message.type === "ran") {
        const waiting = runs.get(message.id)
        runs.delete(message.id)
        if ("reply" in message) waiting?.resolve(message.reply)
        else waiting?.reject(new Error(message.error))
      }
      else if (message.type === "turnEnd") {
        const turn: TurnEnd = { key: message.key, tabId: message.tabId, outcome: message.outcome }
        // One failing handler does not keep the others from running.
        const results = await Promise.allSettled(turnEnds.map(async (handler) => handler(turn)))
        for (const result of results) if (result.status === "rejected") post({ type: "error", message: messageOf(result.reason) })
      }
    } catch (error) {
      post({ type: "error", message: messageOf(error) })
    }
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
