import type { Send } from "../platform/handlers"
import { Layouts, type LayoutStore } from "./layouts"
import { Plugins, type KeyedThread } from "./plugins"
import type { PluginRun, RunOptions } from "./runs"

export function startPlugins(host: {
  readonly broadcast: Send; readonly openThread: (tabId: string, thread: KeyedThread) => void
  readonly run: (tabId: string, prompt: string, options: RunOptions) => PluginRun
  readonly store: LayoutStore; readonly report: (error: unknown) => void
  readonly startTimeoutMs?: number; readonly showTimeoutMs?: number
}) {
  const { broadcast, openThread, run, store, report, startTimeoutMs, showTimeoutMs } = host
  const plugins: Plugins = new Plugins({
    broadcast, openThread, run,
    openPanel: (tabId, panel, params) => void layouts.openPanel(tabId, panel, params).catch(report),
    closePanel: (tabId, id) => void layouts.closePanel(tabId, id).catch(report),
    stopped: () => void layouts.resendAll().catch(report),
    ...(startTimeoutMs !== undefined ? { startTimeoutMs } : {}), ...(showTimeoutMs !== undefined ? { showTimeoutMs } : {}),
  })
  const layouts = new Layouts(plugins, store, broadcast)
  return { plugins, layouts, configChanged: () => { plugins.configChanged(); return layouts.redrawAll() }, reload: () => { plugins.reload(); return layouts.redrawAll() }, dropTab: (tabId: string) => { plugins.dropTab(tabId); layouts.dropTab(tabId) } }
}
