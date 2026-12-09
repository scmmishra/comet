import { PLUGIN_NAME } from "@comet/protocol"
import { mkdirSync, watch } from "node:fs"
import { join } from "node:path"
import { cometHome } from "../platform/data-files"
import { packagesFolder } from "./install"
import { pluginSettingsFolder } from "./settings"

/** How long changes settle before the plugins reload, so one install reloads them once. */
const SETTLE_MS = 300

export type InstallChange = "install" | "config"

/**
 * Calls `changed` when a plugin is installed, updated, linked, removed, or turned on or off, such as by
 * `comet plugin` while Comet runs: when an entry in `~/.comet/plugins` comes or goes, the packages'
 * lockfile changes, or `plugins.json` does. An edit inside a plugin's folder does not count. Returns a
 * function that stops watching.
 */
export function watchInstalls(changed: (reason: InstallChange) => void): () => void {
  const plugins = join(cometHome(), "plugins")
  for (const folder of [plugins, packagesFolder()]) mkdirSync(folder, { recursive: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  let pendingReason: InstallChange | undefined
  const settle = (reason: InstallChange) => {
    pendingReason = pendingReason === "install" || reason === "install" ? "install" : "config"
    clearTimeout(timer)
    timer = setTimeout(() => {
      const nextReason = pendingReason ?? "install"
      pendingReason = undefined
      changed(nextReason)
    }, SETTLE_MS)
  }
  const watchers = [
    watch(plugins, (_, file) => (!file || PLUGIN_NAME.test(String(file))) && settle("install")),
    watch(packagesFolder(), (_, file) => file === "bun.lock" && settle("install")),
    watch(cometHome(), (_, file) => file === "plugins.json" && settle("config")),
  ]
  for (const watcher of watchers) watcher.on("error", () => {})
  return () => {
    clearTimeout(timer)
    for (const watcher of watchers) watcher.close()
  }
}

/**
 * Calls `changed` with a plugin's name when its settings file changes, such as when Settings or `comet plugin
 * set` saves one. The plugin hears its settings without a reload. Returns a function that stops watching.
 */
export function watchSettings(changed: (plugin: string) => void): () => void {
  mkdirSync(pluginSettingsFolder(), { recursive: true })
  const pending = new Map<string, ReturnType<typeof setTimeout>>()
  const watcher = watch(pluginSettingsFolder(), (_, file) => {
    const name = file ? String(file) : undefined
    const plugin = name?.endsWith(".json") ? name.slice(0, -".json".length) : undefined
    if (!plugin || !PLUGIN_NAME.test(plugin)) return
    clearTimeout(pending.get(plugin))
    pending.set(plugin, setTimeout(() => changed(plugin), SETTLE_MS))
  })
  watcher.on("error", () => {})
  return () => {
    for (const timer of pending.values()) clearTimeout(timer)
    watcher.close()
  }
}
