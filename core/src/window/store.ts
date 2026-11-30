import type { AgentId, CoreMessage, PluginLayout, TabInfo } from "@comet/protocol"
import type { Send } from "../handlers"
import { isProjectFolder } from "../project-path"
import { mainCheckout } from "../worktrees"
import { loadWindowState, saveWindowState, type TabThread, type WindowState } from "./state"

/** Enough recent folders to pick from. */
const MAX_RECENT = 20

export interface StoreHooks {
  readonly broadcast: Send
  /** The tabs, the one in front or a tab's folder changed, so what is on screen may have. */
  readonly tabsChanged: () => void
  /** A tab moved to another thread. `threadKey` is the full key of a plugin's thread, or undefined for the tab's own. */
  readonly threadShown: (tabId: string, threadKey: string | undefined) => void
}

/**
 * The window as it is saved: its tabs, each tab's thread and layout, and the recent folders. Every change is
 * written at once. A change of a thread, a tab's folder or the recent folders is also told to the app. The app
 * owns the tabs, except the folder each is in.
 */
export class Store {
  private state: WindowState = loadWindowState()

  constructor(private readonly hooks: StoreHooks) {}

  get saved(): WindowState {
    return this.state
  }

  update(change: Partial<WindowState>) {
    this.state = { ...this.state, ...change }
    saveWindowState(this.state)
    if (change.tabs) this.hooks.tabsChanged()
  }

  findTab(tabId: string): TabInfo | undefined {
    return this.state.tabs.find((tab) => tab.id === tabId)
  }

  tab(tabId: string): TabInfo {
    const tab = this.findTab(tabId)
    if (!tab) throw new Error("Comet could not find the tab.")
    return tab
  }

  activeTab(): TabInfo | undefined {
    return this.state.tabs.find((tab) => tab.id === this.state.active)
  }

  /** The folder a saved tab works in. */
  projectOf(tabId: string): string {
    return this.tab(tabId).project
  }

  /** Puts a tab in another folder and tells the app. */
  moveTab(tabId: string, project: string) {
    this.tab(tabId)
    this.update({ tabs: this.state.tabs.map((tab) => (tab.id === tabId ? { ...tab, project } : tab)) })
    this.hooks.broadcast({ type: "tab.moved", tabId, project })
    this.remember([project])
  }

  /** Folders tabs have opened, most recent first, a worktree's by its main checkout. A folder that no longer exists is left out. */
  recent() {
    return this.state.recent.filter(isProjectFolder)
  }

  /** Puts folders first among the recent ones. A repo shows there once, by its main checkout, whichever worktree a tab opened. */
  remember(projects: readonly string[]) {
    this.update({ recent: [...new Set([...projects.map(mainCheckout), ...this.recent()])].slice(0, MAX_RECENT) })
    this.hooks.broadcast({ type: "recent", projects: this.state.recent })
  }

  layout(tabId: string): PluginLayout | undefined {
    return this.state.layouts[tabId]
  }

  setLayout(tabId: string, layout: PluginLayout) {
    this.tab(tabId)
    this.update({ layouts: { ...this.state.layouts, [tabId]: layout } })
  }

  thread(tabId: string): TabThread {
    return this.state.threads[tabId] ?? {}
  }

  /** The agent that runs a tab's thread: the one the thread started on, else the one the tab names. */
  agentOf(tabId: string): AgentId {
    return this.thread(tabId).agent ?? this.tab(tabId).agent
  }

  /** The full key of the plugin thread a tab shows, or undefined while it shows its own thread. */
  threadKeyOf(tabId: string): string | undefined {
    return this.thread(tabId).key
  }

  /** Changes a tab's thread. A tab may close while what changes its thread is read, and its thread then goes with it. */
  updateThread(tabId: string, change: Partial<TabThread>) {
    this.setThread(tabId, { ...this.thread(tabId), ...change })
  }

  setThread(tabId: string, thread: TabThread) {
    if (!this.findTab(tabId)) return
    const before = this.thread(tabId)
    this.update({ threads: { ...this.state.threads, [tabId]: thread } })
    for (const message of threadNews(tabId, before, thread)) this.hooks.broadcast(message)
    if (thread.key !== before.key) this.hooks.threadShown(tabId, thread.key)
  }

  /** What a client that knows nothing of a tab's thread hears of it. */
  threadFacts(tabId: string): CoreMessage[] {
    return threadNews(tabId, {}, this.thread(tabId))
  }
}

/** What the app hears when a tab's thread changes: its branch, its queue, and the session it runs in. */
function threadNews(tabId: string, before: TabThread, thread: TabThread): CoreMessage[] {
  const news: CoreMessage[] = []
  if (thread.branch !== before.branch) news.push({ type: "thread.branch", tabId, ...(thread.branch ? { branch: thread.branch } : {}) })
  if (thread.queue !== before.queue || !!thread.queueHeld !== !!before.queueHeld) news.push({ type: "queue", tabId, messages: thread.queue ?? [], held: !!thread.queueHeld })
  if (thread.sessionId !== before.sessionId || thread.agent !== before.agent) news.push({ type: "thread.session", tabId, ...(thread.sessionId ? { sessionId: thread.sessionId, ...(thread.agent ? { agent: thread.agent } : {}) } : {}) })
  return news
}
