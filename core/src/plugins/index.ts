import type { CoreMessage } from "@comet/protocol"
import { Layouts, type LayoutStore } from "./layouts"
import { Plugins, type KeyedThread } from "./plugins"
import type { PluginRun, RunOptions } from "./runs"

interface PluginHost {
  /** Sends to every client. */
  readonly broadcast: (message: CoreMessage) => void
  /** Shows the thread for a key in a tab, as a plugin asked. */
  readonly openThread: (tabId: string, thread: KeyedThread) => void
  /** Runs a prompt for a tab, in a session no thread shows, as a plugin asked. */
  readonly run: (tabId: string, prompt: string, options: RunOptions) => PluginRun
  /** Where each tab's layout is kept. */
  readonly store: LayoutStore
  /** Tells the user about a failure in something a plugin asked for. */
  readonly report: (error: unknown) => void
  readonly startTimeoutMs?: number
  readonly showTimeoutMs?: number
}

/**
 * The plugins and the layouts that draw them. A plugin opens and closes panels through the layouts, and
 * the layouts draw what the plugins offer, so the two are made together.
 */
export function startPlugins({ broadcast, openThread, run, store, report, startTimeoutMs, showTimeoutMs }: PluginHost) {
  const plugins: Plugins = new Plugins({
    broadcast,
    openThread,
    run,
    openPanel: (tabId, panel, params) => void layouts.openPanel(tabId, panel, params).catch(report),
    closePanel: (tabId, id) => void layouts.closePanel(tabId, id).catch(report),
    stopped: () => void layouts.resendAll().catch(report),
    ...(startTimeoutMs !== undefined ? { startTimeoutMs } : {}),
    ...(showTimeoutMs !== undefined ? { showTimeoutMs } : {}),
  })
  const layouts = new Layouts(plugins, store, broadcast)
  return {
    plugins,
    layouts,
    /** Stops workers that were turned off in `plugins.json` and lays out every tab again without disturbing active workers. */
    configChanged() {
      plugins.configChanged()
      return layouts.redrawAll()
    },
    /** Loads every plugin again, then lays out every tab again. */
    reload() {
      plugins.reload()
      return layouts.redrawAll()
    },
    dropTab(tabId: string) {
      plugins.dropTab(tabId)
      layouts.dropTab(tabId)
    },
  }
}
