import type { TurnOutcome } from "@comet/plugin"
import type { FromPlugin, Offers, RunChoice, ToPlugin, ViewRequest, ViewResult } from "@comet/plugin/host"
import { contributionId, splitContributionId, type CoreMessage, type PanelParams, type PluginContributions, type ProjectSetup, type UiValue } from "@comet/protocol"
import { errorMessage } from "../platform/errors"
import { isProjectFolder } from "../engine/project/project-path"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { cometHome } from "../platform/data-files"
import { bundlePlugin } from "./bundle"
import { checkPlugin, readManifest } from "./manifest"
import { pluginSettingValues } from "./settings"
import { enabledPlugins, pluginProjects, pluginsOn } from "./config"
import type { PluginRun, RunOptions } from "./runs"

export const WORKER_START_TIMEOUT_MS = 15_000
export const WORKER_SHOW_TIMEOUT_MS = 10_000

type Send = (message: CoreMessage) => void

const ENTRIES = ["index.tsx", "index.ts"]

export interface KeyedThread {
  readonly key: string
  readonly title?: string
  readonly prompt?: string
}

interface PluginHooks {
  readonly broadcast: Send
  readonly openThread: (tabId: string, thread: KeyedThread) => void
  readonly run: (tabId: string, prompt: string, options: RunOptions) => PluginRun
  readonly openPanel: (tabId: string, panel: string, params: PanelParams) => void
  readonly closePanel: (tabId: string, id: string) => void
  readonly stopped: (plugin: string) => void
  readonly startTimeoutMs?: number
  readonly showTimeoutMs?: number
}

interface Running {
  readonly worker: Worker
  readonly offers: Offers
  readonly showing: Map<number, { readonly resolve: (views: readonly ViewResult[]) => void; readonly reject: (error: Error) => void; readonly timer: ReturnType<typeof setTimeout> }>
  readonly runs: Map<number, { readonly tabId: string; readonly run: PluginRun }>
  readonly snapshotReplies: Send[]
  stopped: boolean
}

type ProjectOffers = { readonly [K in keyof Offers]: readonly (Omit<Offers[K][number], "name"> & { readonly id: string })[] }

const pluginsFolder = () => join(cometHome(), "plugins")

const ownKey = (plugin: string, threadKey: string | undefined) => {
  if (!threadKey) return undefined
  const { plugin: owner, name } = splitContributionId(threadKey)
  return owner === plugin ? name : undefined
}

export class Plugins {
  private running = new Map<string, Promise<Running>>()
  private failed = new Map<string, Error>()
  private visibleSent = new Map<string, string>()
  private seq = 0
  private generation = 0
  private readonly pluginGeneration = new Map<string, number>()

  constructor(private readonly hooks: PluginHooks) {}

  async offers(project: string): Promise<ProjectOffers> {
    const started = await Promise.all(
      pluginsOn(project).map((plugin) =>
        this.start(plugin).then(
          (running) => ({ plugin, offers: running.offers }),
          () => undefined,
        ),
      ),
    )
    const all = started.filter((found) => found !== undefined)
    const named = <K extends keyof Offers>(kind: K) =>
      all.flatMap(({ plugin, offers }) => (offers[kind] as readonly { name: string }[]).map(({ name, ...rest }) => ({ ...rest, id: contributionId(plugin, name) }))) as unknown as ProjectOffers[K]
    return { sidebars: named("sidebars"), panels: named("panels"), cards: named("cards"), setups: named("setups"), commands: named("commands") }
  }

  async find<K extends keyof Offers>(project: string, kind: K, id: string): Promise<ProjectOffers[K][number]> {
    const found = (await this.offers(project))[kind].find((offered) => offered.id === id)
    if (found) return found
    const failure = this.failed.get(splitContributionId(id).plugin)
    throw failure ? new Error(`${id} is not available: ${failure.message}`) : new Error(`No plugin on in this project offers ${id}.`)
  }

  async show(tabId: string, project: string, views: readonly ViewRequest[], open: readonly string[], threadKey?: string): Promise<Map<string, ViewResult>> {
    const byPlugin = new Map<string, ViewRequest[]>()
    for (const view of views) {
      const { plugin } = splitContributionId(view.key)
      byPlugin.set(plugin, [...(byPlugin.get(plugin) ?? []), view])
    }
    const timeoutMs = this.hooks.showTimeoutMs ?? WORKER_SHOW_TIMEOUT_MS
    const answers = await Promise.all(
      [...this.running.keys()].map(async (plugin) => {
        const running = await this.running.get(plugin)!.catch(() => undefined)
        if (!running) return []
        const seq = ++this.seq
        const { promise, resolve, reject } = Promise.withResolvers<readonly ViewResult[]>()
        const timer = setTimeout(() => {
          if (running.showing.delete(seq)) reject(new Error(`The ${plugin} plugin took too long to draw its views.`))
        }, timeoutMs)
        running.showing.set(seq, { resolve, reject, timer })
        const thread = ownKey(plugin, threadKey)
        this.post(running, { type: "show", seq, tabId, project, views: byPlugin.get(plugin) ?? [], open, ...(thread ? { thread } : {}) })
        return promise.catch((error: Error) => (byPlugin.get(plugin) ?? []).map((view) => ({ key: view.key, error: error.message })))
      }),
    )
    return new Map(answers.flat().map((result) => [result.key, result]))
  }

  async contributions(project: string): Promise<PluginContributions> {
    const offered = await this.offers(project)
    return {
      panels: offered.panels.flatMap(({ id, title, params }) => (params.length === 0 ? [{ id, title: title! }] : [])),
      setups: offered.setups.map(({ id, title }) => ({ id, title })),
      commands: offered.commands,
    }
  }

  async setups(active: string): Promise<ProjectSetup[]> {
    const projects = [active, ...pluginProjects().filter((project) => project !== active && isProjectFolder(project))]
    const offers = await Promise.all(projects.map((project) => this.offers(project)))
    const seen = new Set<string>()
    const found: ProjectSetup[] = []
    for (let i = 0; i < projects.length; i++) {
      const project = projects[i]!
      for (const { id, title } of offers[i]!.setups) {
        if (seen.has(id)) continue
        seen.add(id)
        found.push({ project, id, title })
      }
    }
    return found
  }

  async command(tabId: string, project: string, id: string, input?: string) {
    await this.find(project, "commands", id)
    const { plugin, name } = splitContributionId(id)
    this.post(await this.start(plugin), { type: "command", tabId, project, name, ...(input !== undefined ? { input } : {}) })
  }

  async event(plugin: string, handler: number, args: readonly UiValue[]) {
    const running = await this.running.get(plugin)
    if (!running) throw new Error(`The plugin ${plugin} is not running.`)
    this.post(running, { type: "event", handler, args })
  }

  visible(tabId: string | undefined, keys: readonly string[]) {
    for (const [plugin, running] of this.running) {
      const mine = keys.filter((key) => splitContributionId(key).plugin === plugin)
      const message: ToPlugin = { type: "visible", ...(tabId && mine.length ? { tabId } : {}), keys: mine }
      const json = JSON.stringify(message)
      if (this.visibleSent.get(plugin) === json) continue
      this.visibleSent.set(plugin, json)
      void running.then((found) => this.post(found, message)).catch(() => undefined)
    }
  }

  turnEnded(tabId: string, threadKey: string, outcome: TurnOutcome) {
    const { plugin, name } = splitContributionId(threadKey)
    void this.running.get(plugin)?.then((found) => this.post(found, { type: "turnEnd", tabId, key: name, outcome })).catch(() => undefined)
  }

  threadShown(tabId: string, threadKey: string | undefined) {
    for (const [plugin, running] of this.running) {
      const key = ownKey(plugin, threadKey)
      void running.then((found) => this.post(found, { type: "threadShown", tabId, ...(key ? { key } : {}) })).catch(() => undefined)
    }
  }

  dropTab(tabId: string) {
    this.each((found) => {
      this.post(found, { type: "drop", tabId })
      for (const { tabId: runIn, run } of found.runs.values()) if (runIn === tabId) run.stop()
    })
  }

  resend(target: Send = this.hooks.broadcast) {
    this.each((found) => {
      found.snapshotReplies.push(target)
      this.post(found, { type: "snapshot" })
    })
  }

  stop() {
    this.each((found) => stopRunning(found, "resolve-empty"))
  }

  configChanged() {
    const active = enabledPlugins()
    this.failed.clear()
    for (const [plugin, running] of [...this.running]) {
      if (active.has(plugin)) continue
      this.pluginGeneration.set(plugin, (this.pluginGeneration.get(plugin) ?? 0) + 1)
      this.running.delete(plugin)
      this.visibleSent.delete(plugin)
      this.hooks.broadcast({ type: "plugin.ops", plugin, ops: [], reset: true })
      void running.then((found) => stopRunning(found, "resolve-empty"), () => undefined)
    }
  }

  private each(act: (running: Running) => void) {
    for (const running of this.running.values()) void running.then(act, () => undefined)
  }

  reload() {
    const stopping = [...this.running]
    this.generation++
    this.running.clear()
    this.failed.clear()
    this.visibleSent.clear()
    for (const [plugin, running] of stopping) {
      this.hooks.broadcast({ type: "plugin.ops", plugin, ops: [], reset: true })
      void running.then((found) => stopRunning(found, "resolve-empty"), () => undefined)
    }
  }

  async settingsChanged(plugin: string) {
    const running = await this.running.get(plugin)?.catch(() => undefined)
    if (!running) return
    const settings = readManifest(join(pluginsFolder(), plugin))?.settings ?? []
    this.post(running, { type: "settings", settings: pluginSettingValues(plugin, settings) })
  }

  private start(plugin: string): Promise<Running> {
    const failure = this.failed.get(plugin)
    if (failure) return Promise.reject(failure)
    let running = this.running.get(plugin)
    if (!running) {
      running = this.launch(plugin)
      this.running.set(plugin, running)
      const started = running
      running.catch((error: Error) => this.running.get(plugin) === started && this.fail(plugin, error, "could not start"))
    }
    return running
  }

  private fail(plugin: string, error: Error, what: string) {
    this.running.delete(plugin)
    this.visibleSent.delete(plugin)
    this.failed.set(plugin, error)
    this.hooks.broadcast({ type: "error", message: `The ${plugin} plugin ${what}`, detail: error.message })
  }

  private async launch(plugin: string): Promise<Running> {
    const folder = join(pluginsFolder(), plugin)
    const entry = ENTRIES.map((file) => join(folder, file)).find(existsSync)
    if (!entry) throw new Error(`Comet found no plugin at ${folder}. A plugin starts from index.tsx or index.ts.`)
    const settings = checkPlugin(folder, plugin)?.settings ?? []
    // A Bun Worker gets the startup environment, not the login PATH, so it gets a copy.
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
    const generation = this.generation
    const pluginGen = this.pluginGeneration.get(plugin) ?? 0
    const startTimeoutMs = this.hooks.startTimeoutMs ?? WORKER_START_TIMEOUT_MS
    const worker = new Worker(await bundlePlugin(plugin, entry), { env })
    const stale = () => generation !== this.generation || pluginGen !== (this.pluginGeneration.get(plugin) ?? 0)
    return new Promise<Running>((resolve, reject) => {
      let settled = false
      let running: Running | undefined
      const startTimer = setTimeout(() => failStart(new Error(`The ${plugin} plugin took too long to start.`)), startTimeoutMs)
      const failStart = (error: Error) => {
        if (settled) return
        settled = true
        clearTimeout(startTimer)
        worker.terminate()
        reject(error)
      }
      const crash = (error: Error) => {
        if (!running || running.stopped || stale()) return
        stopRunning(running, error)
        this.fail(plugin, error, "stopped")
        this.hooks.broadcast({ type: "plugin.ops", plugin, ops: [], reset: true })
        this.hooks.stopped(plugin)
      }
      worker.onmessage = (event: MessageEvent<FromPlugin>) => {
        const message = event.data
        if (stale()) {
          if (!settled) failStart(new Error("The plugin was reloaded before it started."))
          return
        }
        if (message.type === "ready") {
          if (settled) return
          settled = true
          clearTimeout(startTimer)
          running = { worker, offers: message.offers, showing: new Map(), runs: new Map(), snapshotReplies: [], stopped: false }
          resolve(running)
        } else if (message.type === "failed") {
          failStart(new Error(message.message))
        } else if (running) this.receive(plugin, running, message)
      }
      worker.onerror = (event) => {
        const error = new Error(event.message)
        if (!settled) return failStart(error)
        crash(error)
      }
      worker.addEventListener("close", () => {
        if (!settled) return failStart(new Error(`The ${plugin} plugin exited before it was ready.`))
        crash(new Error(`The ${plugin} plugin exited unexpectedly.`))
      })
      worker.postMessage({ type: "init", settings: pluginSettingValues(plugin, settings) } satisfies ToPlugin)
    })
  }

  private receive(plugin: string, running: Running, message: FromPlugin) {
    if (message.type === "ops") this.hooks.broadcast({ type: "plugin.ops", plugin, ops: message.ops })
    else if (message.type === "snapshot") (running.snapshotReplies.shift() ?? this.hooks.broadcast)({ type: "plugin.ops", plugin, ops: message.ops, reset: true })
    else if (message.type === "shown") {
      const waiting = running.showing.get(message.seq)
      if (waiting) {
        clearTimeout(waiting.timer)
        running.showing.delete(message.seq)
        waiting.resolve(message.views)
      }
    } else if (message.type === "thread") {
      const { tabId, key, title, prompt } = message
      this.hooks.openThread(tabId, { key: contributionId(plugin, key), ...(title ? { title } : {}), ...(prompt ? { prompt } : {}) })
    } else if (message.type === "run") this.run(running, message.id, message.tabId, message.prompt, message.options)
    else if (message.type === "stopRun") running.runs.get(message.id)?.run.stop()
    else if (message.type === "open") this.hooks.openPanel(message.tabId, message.panel, message.params ?? {})
    else if (message.type === "close") this.hooks.closePanel(message.tabId, message.id)
    else if (message.type === "toast") this.hooks.broadcast({ type: "notice", message: message.message })
    else if (message.type === "error") this.hooks.broadcast({ type: "error", message: `Something in the ${plugin} plugin failed`, detail: message.message })
  }

  private run(running: Running, id: number, tabId: string, prompt: string, options: RunChoice) {
    let run: PluginRun
    try {
      run = this.hooks.run(tabId, prompt, options)
    } catch (error) {
      return this.post(running, { type: "ran", id, error: errorMessage(error) })
    }
    running.runs.set(id, { tabId, run })
    void run.done
      .then(
        (reply): ToPlugin => ({ type: "ran", id, reply }),
        (error): ToPlugin => ({ type: "ran", id, error: errorMessage(error) }),
      )
      .then((answer) => running.runs.delete(id) && this.post(running, answer))
  }

  private post(running: Running, message: ToPlugin) {
    running.worker.postMessage(message)
  }
}

function stopRunning(running: Running, resolution: "resolve-empty" | Error) {
  if (running.stopped) return
  running.stopped = true
  for (const waiting of running.showing.values()) {
    clearTimeout(waiting.timer)
    if (resolution === "resolve-empty") waiting.resolve([])
    else waiting.reject(resolution)
  }
  running.showing.clear()
  closeRuns(running)
  running.worker.terminate()
}

function closeRuns(running: Running) {
  for (const { run } of running.runs.values()) run.close()
  running.runs.clear()
}
