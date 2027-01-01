import type { AgentId, CoreMessage, ImageAttachment, PluginLayout, TabInfo } from "@comet/protocol"
import { LoopStore, type MirroredThreadMeta, type UpdateThreadPatch } from "../engine/store"
import { isTaskMessage, stripPromptWrappers } from "../engine/handoff"
import { checkoutRoot, mainCheckout, samePath } from "../platform/checkouts"
import { isProjectFolder, requireProjectFolder } from "../engine/project/project-path"
import type { Send } from "../platform/handlers"
import { loadAndMigrateWindowState } from "./migrate"
import { refAgent, refSession, saveWindowState, saveWindowStateAsync, windowStatePath, type TabThread, type WaitingMessage, type WindowState } from "./state"

export const SAVE_DEBOUNCE_MS = 100
const NO_QUEUE = { messages: [], held: false }
export interface StoreHooks {
  readonly broadcast: Send; readonly loopStore: LoopStore; readonly tabsChanged: () => void
  readonly threadShown: (tabId: string, threadKey: string | undefined) => void
  readonly tabMoved?: (tabId: string) => void
  readonly projectsLeft?: (projects: readonly string[]) => void
  readonly onNoticesChanged?: () => void
}
export const publicSessionId = (row: Pick<MirroredThreadMeta, "id" | "nativeSessionId" | "replayReason">): string | undefined =>
  row.nativeSessionId ?? (row.replayReason ? row.id : undefined)

/** The row whose tasks a thread takes once its agent's session opens. A fork copies its source's handoff, but not its tasks. */
export const tasksFrom = (row: MirroredThreadMeta): string | undefined => (row.handoff && !row.forkedFrom && !publicSessionId(row) ? row.handoff.from : undefined)

const TAB_FIELDS = ["agent", "threadStart", "turnFrom", "turnTo", "context", "branch", "pluginKey", "rewind", "movedAt", "handoff"] as const

export function rowToTabThread(row: MirroredThreadMeta | undefined): TabThread {
  if (!row) return {}
  const out: Record<string, unknown> = { id: row.id }, sessionId = publicSessionId(row)
  if (sessionId) out.sessionId = sessionId
  for (const k of TAB_FIELDS) if (row[k] !== undefined) out[k] = row[k]
  return out as TabThread
}

function toUpdatePatch(change: Partial<Omit<TabThread, "id">>): UpdateThreadPatch {
  const patch: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(change)) patch[k === "sessionId" ? "nativeSessionId" : k] = v ?? null
  return patch as UpdateThreadPatch
}

const wireQueue = (tabId: string, messages: readonly WaitingMessage[], held: boolean): CoreMessage => ({
  type: "queue", tabId, messages: messages.map(({ newWorktree: _, ...m }) => (isTaskMessage(m.text) ? { ...m, text: stripPromptWrappers(m.text), task: true as const } : m)), held,
})

function threadNews(tabId: string, before: TabThread, after: TabThread): CoreMessage[] {
  const news: CoreMessage[] = []
  if (after.branch !== before.branch) news.push({ type: "thread.branch", tabId, ...(after.branch ? { branch: after.branch } : {}) })
  if (after.sessionId !== before.sessionId || after.agent !== before.agent) {
    news.push({ type: "thread.session", tabId, ...(after.sessionId ? { sessionId: after.sessionId, ...(after.agent ? { agent: after.agent } : {}) } : {}) })
  }
  return news
}

export class Store {
  private readonly shown = new Map<string, symbol>()
  private readonly staleSpace = new Set<string>()
  private readonly path = windowStatePath()
  readonly loopStore: LoopStore
  private state: WindowState
  private saveTimer?: ReturnType<typeof setTimeout>
  private dirty = false
  private saving = false
  private generation = 0

  constructor(private readonly hooks: StoreHooks) {
    this.loopStore = hooks.loopStore
    this.state = loadAndMigrateWindowState(this.path, this.loopStore).state
  }

  get saved(): WindowState { return this.state }
  findTab(tabId: string) { return this.state.tabs.find((t) => t.id === tabId) }
  tab(tabId: string): TabInfo { const t = this.findTab(tabId); if (!t) throw new Error("Comet could not find the tab."); return t }
  activeTab() { return this.state.tabs.find((t) => t.id === this.state.active) }
  frontTab() { return this.activeTab() ?? this.state.tabs[0] }
  markSpaceStale(project: string) { this.staleSpace.add(project) }
  clearSpaceStale(project: string) { this.staleSpace.delete(project) }
  takeSpaceStale(project: string) { return this.staleSpace.delete(project) }
  projectOf(tabId: string) { return this.tab(tabId).project }
  recent() { return this.state.recent.filter(isProjectFolder) }
  layout(tabId: string) { return this.state.layouts[tabId] }
  setLayout(tabId: string, layout: PluginLayout) { this.tab(tabId); this.update({ layouts: { ...this.state.layouts, [tabId]: layout } }) }
  threadRow(tabId: string) { const id = this.state.tabThreads[tabId]; return id ? this.loopStore.getThreadById(id) : undefined }
  threadIdOf(tabId: string) { return this.threadRow(tabId)?.id }
  thread(tabId: string) { return rowToTabThread(this.threadRow(tabId)) }
  agentOf(tabId: string): AgentId { return this.threadRow(tabId)?.agent ?? this.tab(tabId).agent }
  threadKeyOf(tabId: string) { return this.threadRow(tabId)?.pluginKey }
  findTabShowingKey(project: string, key: string) { return this.state.tabs.find((t) => t.project === project && this.threadKeyOf(t.id) === key) }
  tabsShowing(threadId: string) { return this.state.tabs.filter((t) => this.state.tabThreads[t.id] === threadId) }
  shownElsewhere(threadId: string, tabId: string) { return this.tabsShowing(threadId).some((t) => t.id !== tabId) }
  /** The tab that acts for a thread: the active one if it shows the thread, else the first that does. */
  primaryTab(threadId: string): TabInfo | undefined { const tabs = this.tabsShowing(threadId); return tabs.find((t) => t.id === this.state.active) ?? tabs[0] }
  queue(tabId: string): { readonly messages: readonly WaitingMessage[]; readonly held: boolean } { const id = this.threadIdOf(tabId); return id ? this.loopStore.getQueue(id) : NO_QUEUE }
  keepsQueued(tabId: string, id: string) { const threadId = this.threadIdOf(tabId); return !!threadId && this.loopStore.hasQueueItem(threadId, id) }
  nextQueued(tabId: string) { const q = this.queue(tabId); return q.held ? undefined : q.messages[0] }
  setQueueHeldFor(threadId: string, held: boolean) { if (this.loopStore.setQueueHeld(threadId, held)) { this.broadcastQueueFor(threadId); this.hooks.onNoticesChanged?.() } }
  setQueueHeld(tabId: string, held: boolean) { const id = this.threadIdOf(tabId); if (id) this.setQueueHeldFor(id, held) }
  broadcastQueueFor(threadId: string) {
    const { messages, held } = this.loopStore.getQueue(threadId)
    for (const { id } of this.tabsShowing(threadId)) this.hooks.broadcast(wireQueue(id, messages, held))
  }
  patchTab(tabId: string, patch: Partial<TabInfo>) { if (this.findTab(tabId)) this.update({ tabs: this.state.tabs.map((t) => (t.id === tabId ? { ...t, ...patch } : t)) }) }
  moveTab(tabId: string, project: string) {
    requireProjectFolder(project)
    const row = this.threadRow(tabId)
    if (row && !publicSessionId(row)) this.loopStore.updateThreadById(row.id, { project, originProject: project })
    this.patchTab(tabId, { project }); this.hooks.broadcast({ type: "tab.moved", tabId, project }); this.remember([project]); this.hooks.tabMoved?.(tabId)
  }
  remember(projects: readonly string[]) { this.update({ recent: [...new Set([...projects.map(mainCheckout), ...this.recent()])].slice(0, 20) }); this.hooks.broadcast({ type: "recent", projects: this.state.recent }) }

  update(change: Partial<WindowState>) {
    const prevTabs = change.tabs ? this.state.tabs : undefined
    this.state = { ...this.state, ...change }; this.dirty = true; this.generation++
    this.scheduleSave()
    if (change.tabs) {
      for (const id of this.shown.keys()) if (!this.findTab(id)) this.shown.delete(id)
      for (const p of this.staleSpace) if (!this.state.tabs.some((t) => t.project === p)) this.staleSpace.delete(p)
      this.hooks.tabsChanged()
      const left = [...new Set(prevTabs!.map((t) => t.project))].filter((p) => !this.state.tabs.some((t) => t.project === p))
      if (left.length) this.hooks.projectsLeft?.(left)
    }
    if (change.tabThreads !== undefined || change.tabs !== undefined || change.active !== undefined) this.hooks.onNoticesChanged?.()
  }

  flush() {
    clearTimeout(this.saveTimer); this.saveTimer = undefined; this.generation++
    if (!this.dirty && !this.saving) return
    this.dirty = false; saveWindowState(this.path, this.state)
  }
  private scheduleSave() { if (!this.saveTimer && !this.saving) { this.saveTimer = setTimeout(() => void this.persist(), SAVE_DEBOUNCE_MS); this.saveTimer.unref() } }
  private async persist() {
    this.saveTimer = undefined
    if (!this.dirty || this.saving) return
    this.saving = true
    try {
      while (this.dirty) {
        this.dirty = false; const snapshot = this.state, gen = this.generation
        await saveWindowStateAsync(this.path, snapshot).catch(() => {})
        if (this.generation !== gen) this.dirty = true
      }
    } finally { this.saving = false; if (this.dirty) this.scheduleSave() }
  }

  ensureThreadId(tabId: string): string {
    const existing = this.threadIdOf(tabId); if (existing) return existing
    const id = this.loopStore.createThread({ project: this.tab(tabId).project })
    this.update({ tabThreads: { ...this.state.tabThreads, [tabId]: id } })
    return id
  }
  /** The thread a row is a fork of, as a client finds it. A fork of a task may run on another agent than that thread. */
  forkSource(row: Pick<MirroredThreadMeta, "forkedFrom"> | undefined): { readonly forkedFrom?: string; readonly forkedFromAgent?: AgentId } {
    const ref = row?.forkedFrom
    if (!ref) return {}
    if (ref.includes("\n")) return { forkedFrom: refSession(ref), forkedFromAgent: refAgent(ref) }
    const source = this.loopStore.getThreadById(ref)
    return source ? { forkedFrom: publicSessionId(source) ?? source.id, ...(source.agent ? { forkedFromAgent: source.agent } : {}) } : { forkedFrom: ref }
  }
  watch(tabId: string): () => boolean {
    const shown = this.shown.get(tabId) ?? Symbol(); this.shown.set(tabId, shown)
    return () => !!this.findTab(tabId) && this.shown.get(tabId) === shown
  }
  allThreads(): { readonly project: string; readonly tabId?: string; readonly threadId?: string; readonly thread: TabThread }[] {
    return [
      ...this.state.tabs.map((t) => { const r = this.threadRow(t.id); return { project: t.project, tabId: t.id, threadId: r?.id, thread: rowToTabThread(r) } }),
      ...this.state.closed.map(({ tab, threadId }) => ({ project: tab.project, threadId, thread: threadId ? rowToTabThread(this.loopStore.getThreadById(threadId)) : {} })),
      ...this.loopStore.listKeyedThreads().map(({ project, thread }) => ({ project, threadId: thread.id, thread: rowToTabThread(thread) })),
    ]
  }
  threadsIn(project: string) { const root = checkoutRoot(project) ?? project; return this.allThreads().filter((e) => samePath(checkoutRoot(e.project) ?? e.project, root)) }
  private emitThreadNews(tabId: string, before: TabThread, after: TabThread) {
    for (const m of threadNews(tabId, before, after)) this.hooks.broadcast(m)
    if (after.pluginKey !== before.pluginKey) this.hooks.threadShown(tabId, after.pluginKey)
  }

  updateThread(tabId: string, change: Partial<Omit<TabThread, "id">>) { if (this.findTab(tabId) && !this.loopStore.isClosed) this.updateThreadFor(this.ensureThreadId(tabId), change) }
  updateThreadFor(threadId: string, change: Partial<Omit<TabThread, "id">>) {
    if (this.loopStore.isClosed) return
    const mayEmit = "branch" in change || "sessionId" in change || "agent" in change || "pluginKey" in change
    const read = () => rowToTabThread(this.loopStore.getThreadById(threadId)), before = mayEmit ? read() : undefined
    this.loopStore.updateThreadById(threadId, toUpdatePatch(change))
    if (!before) return
    const after = read()
    for (const { id } of this.tabsShowing(threadId)) this.emitThreadNews(id, before, after)
  }

  bindNativeSession(threadId: string, driver: AgentId, nativeSessionId: string, project: string, extra?: UpdateThreadPatch, forceBroadcast = false) {
    if (this.loopStore.isClosed) return
    const openTabs = this.tabsShowing(threadId)
    const beforeByTab = new Map(openTabs.map((t) => [t.id, this.thread(t.id)] as const))
    this.loopStore.bindNativeSession(threadId, driver, nativeSessionId, project)
    if (extra) this.loopStore.updateThreadById(threadId, extra)
    for (const tab of openTabs) {
      const news = threadNews(tab.id, beforeByTab.get(tab.id)!, this.thread(tab.id))
      if (forceBroadcast && !news.some((m) => m.type === "thread.session")) news.push({ type: "thread.session", tabId: tab.id, sessionId: nativeSessionId, agent: driver })
      for (const m of news) this.hooks.broadcast(m)
    }
  }

  bindThread(tabId: string, threadId: string | undefined) {
    if (!this.findTab(tabId)) return
    this.shown.set(tabId, Symbol())
    const before = this.thread(tabId), waited = this.queue(tabId).messages.length > 0, tabThreads = { ...this.state.tabThreads }
    if (threadId) tabThreads[tabId] = threadId; else delete tabThreads[tabId]
    this.update({ tabThreads })
    const { messages, held } = this.queue(tabId)
    if (waited || messages.length) this.hooks.broadcast(wireQueue(tabId, messages, held))
    this.emitThreadNews(tabId, before, this.thread(tabId))
  }

  setQueueFor(threadId: string, messages: readonly WaitingMessage[], held = this.loopStore.isQueueHeld(threadId)) {
    this.loopStore.setQueue(threadId, messages, held)
    this.broadcastQueueFor(threadId)
    this.hooks.onNoticesChanged?.()
  }
  prependQueueFor(threadId: string, messages: readonly WaitingMessage[], held?: boolean) { this.setQueueFor(threadId, [...messages, ...this.loopStore.getQueue(threadId).messages], held) }
  /** Moves the user's messages to the thread that takes this one's place. A report stays with the thread that delegated its task. */
  moveOwnQueue(from: string, to: string) {
    const { messages, held } = this.loopStore.getQueue(from), own = messages.filter((m) => !isTaskMessage(m.text))
    if (!own.length) return
    this.setQueueFor(from, messages.filter((m) => !own.includes(m)))
    this.setQueueFor(to, own, held)
  }
  addQueue(tabId: string, text: string, images: readonly ImageAttachment[], newWorktree: boolean, first = false, clientId?: string): WaitingMessage {
    const msg: WaitingMessage = { id: crypto.randomUUID(), text, ...(images.length ? { images } : {}), ...(newWorktree ? { newWorktree } : {}), ...(clientId ? { clientId } : {}) }
    const threadId = this.ensureThreadId(tabId), { messages } = this.loopStore.getQueue(threadId)
    this.setQueueFor(threadId, first ? [msg, ...messages] : [...messages, msg]); return msg
  }
  removeQueue(tabId: string, id: string) {
    const threadId = this.threadIdOf(tabId)
    if (threadId && this.loopStore.removeQueueItem(threadId, id) !== "missing") { this.broadcastQueueFor(threadId); this.hooks.onNoticesChanged?.() }
  }
  threadFacts(tabId: string): CoreMessage[] {
    const news = threadNews(tabId, {}, this.thread(tabId)), { messages, held } = this.queue(tabId)
    if (messages.length || held) news.push(wireQueue(tabId, messages, held))
    return news
  }
}
