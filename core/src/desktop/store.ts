import type { AgentId, CoreMessage, PermissionMode, PluginLayout, TabInfo } from "@comet/protocol"
import { BlobStore } from "../engine/blobs"
import type { Send } from "../platform/handlers"
import { isProjectFolder, requireProjectFolder } from "../engine/project/project-path"
import { checkoutRoot, mainCheckout, samePath } from "../engine/git/worktrees"
import { keyedId, keyedProject, loadWindowState, saveWindowState, saveWindowStateAsync, threadRef, windowStatePath, type Handoff, type TabThread, type WindowState } from "./state"

/** Enough recent folders to pick from. */
const MAX_RECENT = 20
/** Coalesces rapid in-turn window state updates (such as mid-turn context ticks) into one async write. */
export const SAVE_DEBOUNCE_MS = 100

export interface StoreHooks {
  readonly broadcast: Send
  readonly blobs?: BlobStore
  /** The tabs, the one in front or a tab's folder changed, so what is on screen may have. */
  readonly tabsChanged: () => void
  /** A tab moved to another thread. `threadKey` is the full key of a plugin's thread, or undefined for the tab's own. */
  readonly threadShown: (tabId: string, threadKey: string | undefined) => void
}

/**
 * The window as it is saved: its tabs, each tab's thread and layout, and the recent folders. State writes
 * are coalesced and flushed asynchronously so rapid turn events never stall the event loop; `flush()` writes
 * pending changes synchronously on shutdown. A change of a thread, a tab's folder or the recent folders is
 * also told to the app. The app owns the tabs, except the folder each is in.
 */
export class Store {
  /** What tells each tab's thread from the one before it. It changes when another thread takes the tab. */
  private readonly shown = new Map<string, symbol>()
  private readonly path = windowStatePath()
  private readonly blobs: BlobStore
  private state: WindowState
  private saveTimer?: ReturnType<typeof setTimeout>
  private dirty = false
  private saving = false
  private generation = 0

  constructor(private readonly hooks: StoreHooks) {
    this.blobs = hooks.blobs ?? new BlobStore()
    this.state = loadWindowState(this.path, this.blobs)
  }

  get saved(): WindowState {
    return this.state
  }

  update(change: Partial<WindowState>) {
    this.state = { ...this.state, ...change }
    this.dirty = true
    this.generation++
    this.scheduleSave()
    if (!change.tabs) return
    // A tab that closes and comes back shows its thread anew, so what waited for it before does not act on it.
    for (const id of this.shown.keys()) if (!this.findTab(id)) this.shown.delete(id)
    this.hooks.tabsChanged()
  }

  /** Cancels any pending debounce timer and writes pending window state synchronously. */
  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
    }
    this.generation++
    if (!this.dirty && !this.saving) return
    this.dirty = false
    saveWindowState(this.path, this.state, this.blobs)
  }

  private scheduleSave() {
    if (this.saveTimer || this.saving) return
    this.saveTimer = setTimeout(() => void this.persist(), SAVE_DEBOUNCE_MS)
    this.saveTimer.unref()
  }

  private async persist() {
    this.saveTimer = undefined
    if (!this.dirty || this.saving) return
    this.saving = true
    try {
      while (this.dirty) {
        this.dirty = false
        const snapshot = this.state
        const gen = this.generation
        try {
          await saveWindowStateAsync(this.path, snapshot, this.blobs)
        } catch {
          // Next update or shutdown flush will persist the latest state.
        }
        // If flush() ran while an older async write was in flight, ensure the flushed state stays newest on disk.
        if (this.generation !== gen) this.dirty = true
      }
    } finally {
      this.saving = false
      if (this.dirty) this.scheduleSave()
    }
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

  projectOf(tabId: string): string {
    return this.tab(tabId).project
  }

  moveTab(tabId: string, project: string) {
    requireProjectFolder(project)
    this.update({ tabs: this.state.tabs.map((tab) => (tab.id === tabId ? { ...tab, project } : tab)) })
    this.hooks.broadcast({ type: "tab.moved", tabId, project })
    this.remember([project])
  }

  /** Persists a core-originated tab rename locally without waiting for an app `tabs.save` round-trip. */
  renameTab(tabId: string, title: string) {
    if (!this.findTab(tabId)) return
    this.update({ tabs: this.state.tabs.map((tab) => (tab.id === tabId ? { ...tab, title } : tab)) })
  }

  /** Persists a core-originated permission mode change locally without waiting for an app `tabs.save` round-trip. */
  setTabMode(tabId: string, permissionMode: PermissionMode) {
    if (!this.findTab(tabId)) return
    this.update({ tabs: this.state.tabs.map((tab) => (tab.id === tabId ? { ...tab, permissionMode } : tab)) })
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

  agentOf(tabId: string): AgentId {
    return this.thread(tabId).agent ?? this.tab(tabId).agent
  }

  /** What a tab's thread continues, when it was handed from another agent: the handoff its session took, else the one that waits for its first turn. */
  handoffOf(tabId: string): Handoff | undefined {
    const { sessionId, handoff } = this.thread(tabId)
    return sessionId ? this.state.handoffs[threadRef(this.agentOf(tabId), sessionId)] : handoff
  }

  /** The full key of the plugin thread a tab shows, or undefined while it shows its own thread. */
  threadKeyOf(tabId: string): string | undefined {
    return this.thread(tabId).key
  }

  /** Gives a check of whether a tab still shows the thread it shows now, for what waits before it acts on that thread. */
  watch(tabId: string): () => boolean {
    const shown = this.shown.get(tabId) ?? Symbol()
    this.shown.set(tabId, shown)
    return () => !!this.findTab(tabId) && this.shown.get(tabId) === shown
  }

  /**
   * The thread for a plugin's key that is away from every tab. Else a new one on the session, the agent and the handoff of the
   * tab that shows the key, with none of that tab's queue, so a message waits in one tab only. Undefined for a key no thread has.
   */
  keyedThread(project: string, key: string): TabThread | undefined {
    const { keyed, tabs } = this.state
    const away = keyed[keyedId(project, key)]
    if (away) return away
    const tab = tabs.find((found) => found.project === project && this.threadKeyOf(found.id) === key)
    if (!tab) return undefined
    const { sessionId, agent, handoff } = this.thread(tab.id)
    return { key, sessionId, agent, handoff }
  }

  /** Every thread the window keeps, with the folder it works in: each tab's, by the tab's id, then those of closed tabs and of plugins' keys that no tab shows. */
  allThreads(): { readonly project: string; readonly tabId?: string; readonly thread: TabThread }[] {
    const { tabs, closed, keyed } = this.state
    return [
      ...tabs.map((tab) => ({ project: tab.project, tabId: tab.id, thread: this.thread(tab.id) })),
      ...closed.map(({ tab, thread }) => ({ project: tab.project, thread: thread ?? {} })),
      ...Object.entries(keyed).map(([id, thread]) => ({ project: keyedProject(id), thread })),
    ]
  }

  /** The threads of `allThreads` that work in the checkout `project` is in, in any folder of it. */
  threadsIn(project: string) {
    const root = checkoutRoot(project) ?? project
    return this.allThreads().filter((kept) => samePath(checkoutRoot(kept.project) ?? kept.project, root))
  }

  /** Changes the thread a tab shows. */
  updateThread(tabId: string, change: Partial<TabThread>) {
    this.writeThread(tabId, { ...this.thread(tabId), ...change })
  }

  /** Remaps saved window references when a pending fork or rewound replay thread binds to a new native session ID. */
  rekeyThread(agent: AgentId, oldSessionId: string, newSessionId: string) {
    if (oldSessionId === newSessionId) return
    const oldRef = threadRef(agent, oldSessionId)
    const newRef = threadRef(agent, newSessionId)
    const remapRef = (ref: string) => (ref === oldRef ? newRef : ref)
    const remapRecord = (record: Readonly<Record<string, string>>) =>
      Object.fromEntries(Object.entries(record).map(([key, value]) => [remapRef(key), remapRef(value)]))
    const remapHandoffs = (handoffs: Readonly<Record<string, Handoff>>) =>
      Object.fromEntries(
        Object.entries(handoffs).map(([key, value]) => [remapRef(key), value.from === oldRef ? { ...value, from: newRef } : value]),
      )
    const changedTabs: string[] = []
    const remapThread = (thread: TabThread, fallbackAgent?: AgentId, openTabId?: string): TabThread => {
      const owns = thread.sessionId === oldSessionId && (thread.agent ?? fallbackAgent) === agent
      if (owns && openTabId) changedTabs.push(openTabId)
      const handoff = thread.handoff?.from === oldRef ? { ...thread.handoff, from: newRef } : thread.handoff
      if (!owns && handoff === thread.handoff) return thread
      return { ...thread, ...(owns ? { sessionId: newSessionId } : {}), ...(handoff ? { handoff } : {}) }
    }
    const tabAgent = new Map(this.state.tabs.map((tab) => [tab.id, tab.agent] as const))
    this.update({
      forks: remapRecord(this.state.forks),
      handoffs: remapHandoffs(this.state.handoffs),
      moved: remapRecord(this.state.moved),
      threads: Object.fromEntries(
        Object.entries(this.state.threads).map(([id, thread]) => {
          const fallback = tabAgent.get(id)
          return [id, remapThread(thread, fallback, fallback ? id : undefined)]
        }),
      ),
      keyed: Object.fromEntries(Object.entries(this.state.keyed).map(([id, thread]) => [id, remapThread(thread)])),
      closed: this.state.closed.map((entry) => (entry.thread ? { ...entry, thread: remapThread(entry.thread, entry.tab.agent) } : entry)),
    })
    for (const tabId of changedTabs) {
      this.hooks.broadcast({ type: "thread.session", tabId, sessionId: newSessionId, agent })
    }
  }

  /** Shows another thread in a tab. */
  setThread(tabId: string, thread: TabThread) {
    this.shown.set(tabId, Symbol())
    this.writeThread(tabId, thread)
  }

  /** A tab may close while what changes its thread is read. Its thread went with it. */
  private writeThread(tabId: string, thread: TabThread) {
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
  if (thread.queue !== before.queue || !!thread.queueHeld !== !!before.queueHeld) news.push({ type: "queue", tabId, messages: (thread.queue ?? []).map(({ newWorktree: _, ...message }) => message), held: !!thread.queueHeld })
  if (thread.sessionId !== before.sessionId || thread.agent !== before.agent) news.push({ type: "thread.session", tabId, ...(thread.sessionId ? { sessionId: thread.sessionId, ...(thread.agent ? { agent: thread.agent } : {}) } : {}) })
  return news
}
