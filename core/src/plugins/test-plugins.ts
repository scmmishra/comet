import { applyOps, type CoreMessage, type PluginLayout, type TabInfo, type TabLayout, type UiNode } from "@comet/protocol"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../test-support"
import { startPlugins } from "."
import type { RunOptions } from "./runs"

export function installPlugin(name: string, source: string) {
  mkdirSync(join(process.env.COMET_HOME!, "plugins", name), { recursive: true })
  writeFileSync(join(process.env.COMET_HOME!, "plugins", name, "index.tsx"), source)
}

export function turnOn(config: { everywhere?: string[]; projects?: Record<string, string[]> }) {
  writeFileSync(join(process.env.COMET_HOME!, "plugins.json"), JSON.stringify(config))
}

export function harness(options: { readonly startTimeoutMs?: number; readonly showTimeoutMs?: number; readonly onActiveRunsChanged?: () => void } = {}) {
  const project = tempFolder("project")
  const saved: Record<string, PluginLayout> = {}
  const sent: CoreMessage[] = []
  const threads: { tabId: string; key: string; title?: string; prompt?: string }[] = []
  const nodes: Record<string, Record<number, UiNode>> = {}
  const runs: { tabId: string; prompt: string; options: RunOptions; stopped: boolean; closed: boolean; answer: (reply: unknown) => void; fail: (error: Error) => void }[] = []
  const screen: { active?: TabInfo } = {}
  const shownThreads: Record<string, string | undefined> = {}
  const folders: Record<string, string> = {}
  const broadcast = (message: CoreMessage) => {
    sent.push(message)
    if (message.type !== "plugin.ops") return
    if (message.reset || !nodes[message.plugin]) nodes[message.plugin] = {}
    applyOps(nodes[message.plugin]!, message.ops)
  }
  const ui = startPlugins({
    broadcast,
    partial: (target) => target,
    openThread: (tabId, thread) => threads.push({ tabId, ...thread }),
    run: (tabId, prompt, options) => {
      const { promise, resolve, reject } = Promise.withResolvers<unknown>()
      const run = { tabId, prompt, options, stopped: false, closed: false, answer: resolve, fail: reject }
      runs.push(run)
      return {
        dir: folders[tabId] ?? project,
        done: promise,
        stop: () => {
          run.stopped = true
          reject(new Error("The run was stopped before it finished."))
        },
        close: () => {
          run.closed = true
          reject(new Error("The run was stopped before it finished."))
        },
      }
    },
    store: { projectOf: (tabId) => folders[tabId] ?? project, layout: (tabId) => saved[tabId], setLayout: (tabId, layout) => (saved[tabId] = layout), activeTab: () => screen.active, threadKeyOf: (tabId) => shownThreads[tabId] },
    report: () => {},
    ...options,
  })
  const { plugins, layouts } = ui
  const showThread = (tabId: string, threadKey: string | undefined) => {
    shownThreads[tabId] = threadKey
    plugins.threadShown(tabId, threadKey)
  }

  const layout = (tabId: string) => sent.findLast((message): message is Extract<CoreMessage, { type: "layout" }> => message.type === "layout" && message.tabId === tabId)?.layout
  const textOf = (plugin: string, id: number): string => {
    const node = nodes[plugin]?.[id]
    return node?.text ?? (node?.children ?? []).map((child) => textOf(plugin, child)).join("")
  }
  const handler = (plugin: string, type: string, prop: string, title?: string) => {
    const node = Object.values(nodes[plugin] ?? {}).find((found) => found.type === type && (title === undefined || found.props.title === title))
    return (node?.props[prop] as { handler: number } | undefined)?.handler
  }
  const offers = async (dir: string) => {
    for (;;) {
      const { offered, late } = plugins.offers(dir)
      if (!late.size) return offered
      await Promise.all(late.values())
    }
  }
  const errors = () => sent.flatMap((message) => (message.type === "error" ? [[message.message, message.detail].filter(Boolean).join(": ")] : []))
  const ids = (found: TabLayout | undefined) => ({ sidebar: found?.sidebar?.id, panels: found?.panels.map((panel) => panel.id), cards: found?.cards.map((card) => card.id) })

  return { project, folders, plugins, offers, layouts, reload: ui.reload, configChanged: ui.configChanged, installChanged: ui.installChanged, settingsChanged: ui.settingsChanged, saved, sent, threads, runs, nodes, screen, showThread, layout, textOf, handler, errors, ids }
}
