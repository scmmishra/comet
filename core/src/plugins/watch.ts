import { PLUGIN_NAME } from "@comet/protocol"
import { mkdirSync, watch } from "node:fs"
import { join } from "node:path"
import { cometHome } from "../platform/data-files"
import { packagesFolder, UPDATE_STAMP } from "./install"
import { pluginSettingsFolder } from "./settings"

export type InstallChange = "install" | "config"
function watchDir(dir: string, onFile: (file: string | null) => void) {
  mkdirSync(dir, { recursive: true })
  const watcher = watch(dir, (_, file) => onFile(file ? String(file) : null))
  return watcher.on("error", () => {})
}

export function watchInstalls(changed: (reason: InstallChange) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined, pending: InstallChange | undefined
  const settle = (reason: InstallChange) => {
    pending = pending === "install" || reason === "install" ? "install" : "config"
    clearTimeout(timer)
    timer = setTimeout(() => { const next = pending ?? "install"; pending = undefined; changed(next) }, 300)
  }
  const watchers = [
    watchDir(join(cometHome(), "plugins"), (f) => (!f || PLUGIN_NAME.test(f)) && settle("install")),
    watchDir(packagesFolder(), (f) => f === UPDATE_STAMP && settle("install")),
    watchDir(cometHome(), (f) => f === "plugins.json" && settle("config")),
  ]
  return () => { clearTimeout(timer); watchers.forEach((w) => w.close()) }
}

export function watchSettings(changed: (plugin: string) => void): () => void {
  const pending = new Map<string, ReturnType<typeof setTimeout>>()
  const watcher = watchDir(pluginSettingsFolder(), (file) => {
    const plugin = file?.endsWith(".json") ? file.slice(0, -5) : undefined
    if (!plugin || !PLUGIN_NAME.test(plugin)) return
    clearTimeout(pending.get(plugin))
    pending.set(plugin, setTimeout(() => changed(plugin), 300))
  })
  return () => { pending.forEach(clearTimeout); watcher.close() }
}
