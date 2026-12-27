import type { Send } from "../platform/handlers"
import { Layouts, type LayoutStore, type PartialSend } from "./layouts"
import { Plugins, type KeyedThread } from "./plugins"
import type { PluginRun, RunOptions } from "./runs"

export function startPlugins(host: {
  readonly broadcast: Send; readonly partial: PartialSend; readonly openThread: (tabId: string, thread: KeyedThread) => void
  readonly run: (tabId: string, prompt: string, options: RunOptions) => PluginRun
  readonly store: LayoutStore; readonly report: (error: unknown) => void
  readonly startTimeoutMs?: number; readonly showTimeoutMs?: number; readonly onActiveRunsChanged?: () => void
}) {
  const { broadcast, partial, openThread, run, store, report, startTimeoutMs, showTimeoutMs, onActiveRunsChanged } = host
  const plugins: Plugins = new Plugins({
    broadcast, openThread, run,
    openPanel: (tabId, panel, params) => void layouts.openPanel(tabId, panel, params).catch(report),
    closePanel: (tabId, id) => void layouts.closePanel(tabId, id).catch(report),
    stopped: () => void layouts.resendAll().catch(report), onActiveRunsChanged,
    ...(startTimeoutMs !== undefined ? { startTimeoutMs } : {}), ...(showTimeoutMs !== undefined ? { showTimeoutMs } : {}),
  })
  const layouts = new Layouts(plugins, store, broadcast, partial)
  return {
    plugins, layouts,
    configChanged: () => layouts.redrawAll(plugins.configChanged()),
    installChanged: async () => { const changed = await plugins.changed(); return layouts.redrawAll(plugins.restart(changed)) },
    settingsChanged: async (plugin: string) => { if (await plugins.settingsChanged(plugin)) await layouts.redrawAll([plugin]) },
    reload: () => layouts.redrawAll(plugins.reload()),
    dropTab: (tabId: string) => { plugins.dropTab(tabId); layouts.dropTab(tabId) },
  }
}
