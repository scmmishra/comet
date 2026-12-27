import type { TurnOutcome } from "@comet/plugin"
import type { FromPlugin, Offers, RunChoice, ToPlugin, ViewRequest, ViewResult } from "@comet/plugin/host"
import { contributionId, splitContributionId, type PanelParams, type PluginContributions, type ProjectSetup, type UiValue } from "@comet/protocol"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { isProjectFolder } from "../engine/project/project-path"
import { isInside } from "../platform/checkouts"
import { cometHome } from "../platform/data-files"
import { errorMessage } from "../platform/errors"
import type { Send } from "../platform/handlers"
import { bundlePlugin, isBuilt } from "./bundle"
import { enabledPlugins, pluginProjects, pluginsOn } from "./config"
import { checkPlugin, readManifest } from "./manifest"
import type { PluginRun, RunOptions } from "./runs"
import { missingSettings, pluginSettingValues } from "./settings"

export const WORKER_START_TIMEOUT_MS = 15_000, WORKER_SHOW_TIMEOUT_MS = 10_000
const pluginsFolder = () => join(cometHome(), "plugins")
const RELOADED = new Error("The plugin was reloaded before it started.")
const entryOf = (plugin: string) => ["index.tsx", "index.ts"].map((f) => join(pluginsFolder(), plugin, f)).find(existsSync)
const ownKey = (plugin: string, threadKey?: string) => { const p = threadKey ? splitContributionId(threadKey) : undefined; return p?.plugin === plugin ? p.name : undefined }

export interface KeyedThread { readonly key: string; readonly title?: string; readonly prompt?: string }
interface PluginHooks {
  readonly broadcast: Send; readonly openThread: (tabId: string, thread: KeyedThread) => void; readonly run: (tabId: string, prompt: string, options: RunOptions) => PluginRun
  readonly openPanel: (tabId: string, panel: string, params: PanelParams) => void; readonly closePanel: (tabId: string, id: string) => void
  readonly stopped: (plugin: string) => void; readonly startTimeoutMs?: number; readonly showTimeoutMs?: number
  readonly onActiveRunsChanged?: () => void
}
/** One start of a plugin. It counts for as long as it is the one in `running`. */
interface Launch { readonly ready: Promise<Running>; running?: Running; /** Ends it before it is ready. */ cancel: (error: Error) => void }
interface Running {
  readonly worker: Worker; readonly offers: Offers; readonly snapshotReplies: Send[]; stopped: boolean
  readonly showing: Map<number, { readonly resolve: (views: readonly ViewResult[]) => void; readonly reject: (error: Error) => void; readonly timer: ReturnType<typeof setTimeout> }>
  readonly runs: Map<number, { readonly tabId: string; readonly run: PluginRun }>
}
type ProjectOffers = { readonly [K in keyof Offers]: readonly (Omit<Offers[K][number], "name"> & { readonly id: string })[] }

export class Plugins {
  private running = new Map<string, Launch>()
  private failed = new Map<string, Error>()
  private visibleSent = new Map<string, string>()
  private seq = 0
  // The last `show` of each tab. An earlier one would undraw the views a tab that moved has in its new folder.
  private readonly shows = new Map<string, number>()
  constructor(private readonly hooks: PluginHooks) {}

  activeRunCount(): number {
    let count = 0
    for (const { running } of this.running.values()) count += running?.runs.size ?? 0
    return count
  }

  async offers(project: string): Promise<ProjectOffers> {
    const all = (await Promise.all(pluginsOn(project).map((p) => this.started(p).then((r) => ({ plugin: p, offers: r.offers }), () => undefined)))).filter((f) => f !== undefined)
    const named = <K extends keyof Offers>(kind: K) => all.flatMap(({ plugin, offers }) => (offers[kind] as readonly { name: string }[]).map(({ name, ...rest }) => ({ ...rest, id: contributionId(plugin, name) }))) as unknown as ProjectOffers[K]
    return { sidebars: named("sidebars"), panels: named("panels"), cards: named("cards"), setups: named("setups"), commands: named("commands") }
  }
  async find<K extends keyof Offers>(project: string, kind: K, id: string): Promise<ProjectOffers[K][number]> {
    const found = (await this.offers(project))[kind].find((o) => o.id === id)
    if (found) return found
    const failure = this.failed.get(splitContributionId(id).plugin)
    throw new Error(failure ? `${id} is not available: ${failure.message}` : `No plugin on in this project offers ${id}.`)
  }
  async show(tabId: string, project: string, views: readonly ViewRequest[], open: readonly string[], threadKey?: string): Promise<Map<string, ViewResult>> {
    const byPlugin = new Map<string, ViewRequest[]>(), show = ++this.seq
    this.shows.set(tabId, show)
    for (const v of views) { const p = splitContributionId(v.key).plugin; byPlugin.set(p, [...(byPlugin.get(p) ?? []), v]) }
    const answers = await Promise.all([...this.running.entries()].map(async ([plugin, launch]) => {
      const running = await launch.ready.catch(() => undefined)
      if (!running || this.shows.get(tabId) !== show) return []
      const seq = ++this.seq, { promise, resolve, reject } = Promise.withResolvers<readonly ViewResult[]>()
      const timer = setTimeout(() => { if (running.showing.delete(seq)) reject(new Error(`The ${plugin} plugin took too long to draw its views.`)) }, this.hooks.showTimeoutMs ?? WORKER_SHOW_TIMEOUT_MS)
      running.showing.set(seq, { resolve, reject, timer })
      const thread = ownKey(plugin, threadKey)
      running.worker.postMessage({ type: "show", seq, tabId, project, views: byPlugin.get(plugin) ?? [], open, ...(thread ? { thread } : {}) } satisfies ToPlugin)
      return promise.catch((e: Error) => (byPlugin.get(plugin) ?? []).map((v) => ({ key: v.key, error: e.message })))
    }))
    return new Map(answers.flat().map((r) => [r.key, r]))
  }
  async contributions(project: string): Promise<PluginContributions> {
    const o = await this.offers(project)
    return { panels: o.panels.flatMap(({ id, title, params }) => (params.length === 0 ? [{ id, title: title! }] : [])), setups: o.setups.map(({ id, title }) => ({ id, title })), commands: o.commands }
  }
  async setups(active: string): Promise<ProjectSetup[]> {
    const projects = [active, ...pluginProjects().filter((p) => p !== active && isProjectFolder(p))], offers = await Promise.all(projects.map((p) => this.offers(p)))
    const seen = new Set<string>(), found: ProjectSetup[] = []
    projects.forEach((project, i) => { for (const { id, title } of offers[i]!.setups) if (!seen.has(id)) { seen.add(id); found.push({ project, id, title }) } })
    return found
  }
  async command(tabId: string, project: string, id: string, input?: string) {
    await this.find(project, "commands", id)
    const { plugin, name } = splitContributionId(id)
    ;(await this.started(plugin)).worker.postMessage({ type: "command", tabId, project, name, ...(input !== undefined ? { input } : {}) } satisfies ToPlugin)
  }
  async event(plugin: string, handler: number, args: readonly UiValue[]) {
    const running = await this.running.get(plugin)?.ready
    if (!running) throw new Error(`The plugin ${plugin} is not running.`)
    running.worker.postMessage({ type: "event", handler, args } satisfies ToPlugin)
  }
  visible(tabs: Readonly<Record<string, readonly string[]>>) {
    for (const [plugin, launch] of this.running) {
      const mine = Object.entries(tabs).flatMap(([tabId, keys]) => { const own = keys.filter((k) => splitContributionId(k).plugin === plugin); return own.length ? [[tabId, own] as const] : [] })
      const msg: ToPlugin = { type: "visible", tabs: Object.fromEntries(mine) }, json = JSON.stringify(msg)
      if (this.visibleSent.get(plugin) !== json) { this.visibleSent.set(plugin, json); this.post(launch, msg) }
    }
  }
  turnEnded(tabId: string, threadKey: string, outcome: TurnOutcome) { const { plugin, name } = splitContributionId(threadKey), p = this.running.get(plugin); if (p) this.post(p, { type: "turnEnd", tabId, key: name, outcome }) }
  threadShown(tabId: string, threadKey?: string) { for (const [p, launch] of this.running) { const key = ownKey(p, threadKey); this.post(launch, { type: "threadShown", tabId, ...(key ? { key } : {}) }) } }
  dropTab(tabId: string) { this.shows.delete(tabId); this.each((r) => { r.worker.postMessage({ type: "drop", tabId } satisfies ToPlugin); for (const { tabId: t, run } of r.runs.values()) if (t === tabId) run.stop() }) }
  closeRunsIn(folder: string) { this.each((r) => { for (const { run } of r.runs.values()) if (isInside(folder, run.dir)) run.close() }) }
  resend(target: Send = this.hooks.broadcast) { this.each((r) => { r.snapshotReplies.push(target); r.worker.postMessage({ type: "snapshot" } satisfies ToPlugin) }) }
  stop() { for (const launch of this.running.values()) this.end(launch, new Error("Comet is closing.")); this.running.clear() }
  reload() { return this.restart(this.names()) }
  configChanged() { const active = enabledPlugins(); return this.restart(this.names().filter((p) => !active.has(p) || this.failed.has(p))) }
  /** Installs may change the config too, as a removal does. */
  async installChanged() {
    const active = enabledPlugins(), names = this.names()
    const built = await Promise.all(names.map((p) => { const entry = entryOf(p); return entry !== undefined && isBuilt(p, entry) }))
    return this.restart(names.filter((p, i) => !active.has(p) || !built[i]))
  }
  /** Answers whether a plugin that failed may start again, since it now has every setting it needs. */
  async settingsChanged(plugin: string): Promise<boolean> {
    const r = await this.running.get(plugin)?.ready.catch(() => undefined)
    if (!r && !this.failed.has(plugin)) return false
    const wanted = readManifest(join(pluginsFolder(), plugin))?.settings ?? [], settings = pluginSettingValues(plugin, wanted)
    if (r) r.worker.postMessage({ type: "settings", settings } satisfies ToPlugin)
    return !r && missingSettings(wanted, settings).length === 0 && this.failed.delete(plugin)
  }

  private names() { return [...this.running.keys(), ...this.failed.keys()] }
  /** Ends these plugins, and forgets that one failed. Each starts again once something asks for it. */
  private restart(plugins: readonly string[]): readonly string[] {
    for (const plugin of plugins) {
      this.failed.delete(plugin)
      const launch = this.running.get(plugin)
      if (!launch) continue
      this.running.delete(plugin); this.visibleSent.delete(plugin); this.end(launch, RELOADED)
      this.hooks.broadcast({ type: "plugin.ops", plugin, ops: [], reset: true })
    }
    return plugins
  }
  private end(launch: Launch, early: Error) { launch.cancel(early); if (launch.running) this.stopRunning(launch.running, "resolve-empty") }
  private post(launch: Launch, message: ToPlugin) { void launch.ready.then((r) => r.worker.postMessage(message), () => undefined) }
  private each(act: (running: Running) => void) { for (const { ready } of this.running.values()) void ready.then(act, () => undefined) }
  /** Waits for a plugin, also over a reload while it starts, unless it is off by then. */
  private started(plugin: string): Promise<Running> { return this.start(plugin).ready.catch((e) => { if (e === RELOADED && enabledPlugins().has(plugin)) return this.started(plugin); throw e }) }
  private start(plugin: string): Launch {
    const known = this.running.get(plugin), failure = this.failed.get(plugin)
    if (known) return known
    const { promise: ready, resolve, reject } = Promise.withResolvers<Running>(), launch: Launch = { ready, cancel: reject }
    ready.catch((e: Error) => this.running.get(plugin) === launch && this.fail(plugin, e, "could not start"))
    if (failure) { reject(failure); return launch }
    this.running.set(plugin, launch)
    this.launch(plugin, launch).then(resolve, reject)
    return launch
  }
  private fail(plugin: string, error: Error, what: string) {
    this.running.delete(plugin); this.visibleSent.delete(plugin); this.failed.set(plugin, error)
    this.hooks.broadcast({ type: "error", message: `The ${plugin} plugin ${what}`, detail: error.message })
  }

  private async launch(plugin: string, launch: Launch): Promise<Running> {
    const folder = join(pluginsFolder(), plugin), entry = entryOf(plugin)
    if (!entry) throw new Error(`Comet found no plugin at ${folder}. A plugin starts from index.tsx or index.ts.`)
    const settings = checkPlugin(folder, plugin)?.settings ?? [], bundle = await bundlePlugin(plugin, entry)
    if (this.running.get(plugin) !== launch) return launch.ready
    // A Bun Worker gets the startup environment, not the login PATH, so it gets a copy.
    const worker = new Worker(bundle, { env: Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)) })
    const { promise, resolve, reject } = Promise.withResolvers<Running>()
    let settled = false, running: Running | undefined
    const timer = setTimeout(() => failStart(new Error(`The ${plugin} plugin took too long to start.`)), this.hooks.startTimeoutMs ?? WORKER_START_TIMEOUT_MS)
    const failStart = (err: Error) => { if (!settled) { settled = true; clearTimeout(timer); worker.terminate(); reject(err) } }
    launch.cancel = failStart
    const failOrCrash = (early: Error, late = early) => {
      if (!settled) return failStart(early)
      if (!running || running.stopped) return
      this.stopRunning(running, late); this.fail(plugin, late, "stopped"); this.hooks.broadcast({ type: "plugin.ops", plugin, ops: [], reset: true }); this.hooks.stopped(plugin)
    }
    worker.onmessage = ({ data: m }: MessageEvent<FromPlugin>) => {
      if (m.type === "ready") { if (!settled) { settled = true; clearTimeout(timer); launch.running = running = { worker, offers: m.offers, showing: new Map(), runs: new Map(), snapshotReplies: [], stopped: false }; resolve(running) } }
      else if (m.type === "failed") failStart(new Error(m.message))
      else if (running && !running.stopped) this.receive(plugin, running, m)
    }
    worker.onerror = (e) => failOrCrash(new Error(e.message))
    worker.addEventListener("close", () => failOrCrash(new Error(`The ${plugin} plugin exited before it was ready.`), new Error(`The ${plugin} plugin exited unexpectedly.`)))
    worker.postMessage({ type: "init", settings: pluginSettingValues(plugin, settings) } satisfies ToPlugin)
    return promise
  }

  private receive(plugin: string, running: Running, message: FromPlugin) {
    const handlers: { [K in FromPlugin["type"]]?: (m: Extract<FromPlugin, { type: K }>) => void } = {
      ops: (m) => this.hooks.broadcast({ type: "plugin.ops", plugin, ops: m.ops }),
      snapshot: (m) => (running.snapshotReplies.shift() ?? this.hooks.broadcast)({ type: "plugin.ops", plugin, ops: m.ops, reset: true }),
      shown: (m) => { const w = running.showing.get(m.seq); if (w) { clearTimeout(w.timer); running.showing.delete(m.seq); w.resolve(m.views) } },
      thread: ({ tabId, key, title, prompt }) => this.hooks.openThread(tabId, { key: contributionId(plugin, key), ...(title ? { title } : {}), ...(prompt ? { prompt } : {}) }),
      run: (m) => this.run(running, m.id, m.tabId, m.prompt, m.options),
      stopRun: (m) => running.runs.get(m.id)?.run.stop(),
      open: (m) => this.hooks.openPanel(m.tabId, m.panel, m.params ?? {}),
      close: (m) => this.hooks.closePanel(m.tabId, m.id),
      toast: (m) => this.hooks.broadcast({ type: "notice", message: m.message }),
      error: (m) => this.hooks.broadcast({ type: "error", message: `Something in the ${plugin} plugin failed`, detail: m.message }),
    }
    ;(handlers[message.type] as ((m: FromPlugin) => void) | undefined)?.(message)
  }

  private run(running: Running, id: number, tabId: string, prompt: string, options: RunChoice) {
    let run: PluginRun
    try { run = this.hooks.run(tabId, prompt, options) } catch (e) { return running.worker.postMessage({ type: "ran", id, error: errorMessage(e) } satisfies ToPlugin) }
    running.runs.set(id, { tabId, run })
    this.hooks.onActiveRunsChanged?.()
    void run.done.then((reply): ToPlugin => ({ type: "ran", id, reply }), (e): ToPlugin => ({ type: "ran", id, error: errorMessage(e) })).then((a) => {
      if (!running.runs.delete(id)) return
      this.hooks.onActiveRunsChanged?.()
      running.worker.postMessage(a)
    })
  }

  private stopRunning(running: Running, resolution: "resolve-empty" | Error) {
    if (running.stopped) return
    running.stopped = true
    for (const w of running.showing.values()) { clearTimeout(w.timer); if (resolution === "resolve-empty") w.resolve([]); else w.reject(resolution) }
    for (const { run } of running.runs.values()) run.close()
    const hadRuns = running.runs.size > 0
    running.showing.clear(); running.runs.clear(); running.worker.terminate()
    if (hadRuns) this.hooks.onActiveRunsChanged?.()
  }
}
