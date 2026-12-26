import type { AgentId, CoreMessage, ImageAttachment, PluginLayout, QueuedMessage, TabInfo } from "@comet/protocol"
import { newsAbout } from "../delegate/news"
import { LoopStore, type MirroredThreadMeta, type UpdateThreadPatch } from "../engine/store"
import { isTaskMessage, stripPromptWrappers } from "../engine/handoff"
import { checkoutRoot, mainCheckout, samePath } from "../engine/git/worktrees"
import { isProjectFolder, requireProjectFolder } from "../engine/project/project-path"
import type { Send } from "../platform/handlers"
import { loadAndMigrateWindowState } from "./migrate"
import { closedQueueOwner, keyedQueueOwner, refSession, saveWindowState, saveWindowStateAsync, tabQueueOwner, windowStatePath, type TabThread, type WaitingMessage, type WindowState } from "./state"

export const SAVE_DEBOUNCE_MS = 100
export interface StoreHooks {
  readonly broadcast: Send; readonly loopStore: LoopStore; readonly tabsChanged: () => void
  readonly threadShown: (tabId: string, threadKey: string | undefined) => void
  readonly projectsLeft?: (projects: readonly string[]) => void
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
  queue(tabId: string) { return this.loopStore.getQueue(tabQueueOwner(tabId)) }
  keepsQueued(tabId: string, id: string) { return this.loopStore.hasQueueItem(tabQueueOwner(tabId), id) || this.loopStore.hasQueueItem(closedQueueOwner(tabId), id) }
  nextQueued(tabId: string) { const q = this.queue(tabId); return q.held ? undefined : q.messages[0] }
  setQueueHeld(tabId: string, held: boolean) { if (this.findTab(tabId) && this.loopStore.setQueueHeld(tabQueueOwner(tabId), held)) this.broadcastQueue(tabId) }
  broadcastQueue(tabId: string, snapshot: { readonly messages: readonly WaitingMessage[]; readonly held: boolean } = this.queue(tabId)) { this.hooks.broadcast(wireQueue(tabId, snapshot.messages, snapshot.held)) }
  patchTab(tabId: string, patch: Partial<TabInfo>) { if (this.findTab(tabId)) this.update({ tabs: this.state.tabs.map((t) => (t.id === tabId ? { ...t, ...patch } : t)) }) }
  moveTab(tabId: string, project: string) { requireProjectFolder(project); this.patchTab(tabId, { project }); this.hooks.broadcast({ type: "tab.moved", tabId, project }); this.remember([project]) }
  remember(projects: readonly string[]) { this.update({ recent: [...new Set([...projects.map(mainCheckout), ...this.recent()])].slice(0, 20) }); this.hooks.broadcast({ type: "recent", projects: this.state.recent }) }

  update(change: Partial<WindowState>) {
    const prevTabs = change.tabs ? this.state.tabs : undefined
    this.state = { ...this.state, ...change }; this.dirty = true; this.generation++
    this.scheduleSave()
    if (!change.tabs) return
    for (const id of this.shown.keys()) if (!this.findTab(id)) this.shown.delete(id)
    for (const p of this.staleSpace) if (!this.state.tabs.some((t) => t.project === p)) this.staleSpace.delete(p)
    this.hooks.tabsChanged()
    const left = [...new Set(prevTabs!.map((t) => t.project))].filter((p) => !this.state.tabs.some((t) => t.project === p))
    if (left.length) this.hooks.projectsLeft?.(left)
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
  resolvePublicId(ref: string): string {
    if (ref.includes("\n")) return refSession(ref)
    const p = this.loopStore.getThreadById(ref)
    return p ? (publicSessionId(p) ?? p.id) : ref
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

  updateThread(tabId: string, change: Partial<Omit<TabThread, "id">>) {
    if (!this.findTab(tabId) || this.loopStore.isClosed) return
    const mayEmit = "branch" in change || "sessionId" in change || "agent" in change || "pluginKey" in change
    const before = mayEmit ? this.thread(tabId) : undefined
    this.loopStore.updateThreadById(this.ensureThreadId(tabId), toUpdatePatch(change))
    if (mayEmit) this.emitThreadNews(tabId, before!, this.thread(tabId))
  }

  bindNativeSession(threadId: string, driver: AgentId, nativeSessionId: string, project: string, extra?: UpdateThreadPatch, forceBroadcast = false) {
    if (this.loopStore.isClosed) return
    const openTabs = this.state.tabs.filter((t) => this.state.tabThreads[t.id] === threadId)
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
    const before = this.thread(tabId), tabThreads = { ...this.state.tabThreads }
    if (threadId) tabThreads[tabId] = threadId; else delete tabThreads[tabId]
    this.update({ tabThreads })
    this.dropStrayNews(tabId)
    this.emitThreadNews(tabId, before, this.thread(tabId))
  }

  parkKeyed(tabId: string, project: string, key: string, threadId: string, hold?: boolean) {
    this.loopStore.setKeyedThread(project, key, threadId); this.loopStore.moveQueue(tabQueueOwner(tabId), keyedQueueOwner(project, key), hold)
  }
  takeKeyed(tabId: string, project: string, key: string): string | undefined {
    const parked = this.loopStore.takeKeyedThread(project, key); if (!parked) return undefined
    this.loopStore.moveQueue(keyedQueueOwner(project, key), tabQueueOwner(tabId)); return parked.id
  }
  private writeQueue(owner: string, messages: readonly WaitingMessage[], held: boolean) {
    const queueHeld = held && messages.length > 0
    if (messages.length) this.loopStore.setQueue(owner, messages, queueHeld); else this.loopStore.deleteQueue(owner)
    return queueHeld
  }
  setQueue(tabId: string, waiting: readonly WaitingMessage[], held = this.loopStore.isQueueHeld(tabQueueOwner(tabId))) {
    if (!this.findTab(tabId)) return
    const messages = waiting.filter((m) => !this.isStrayNews(tabId, m))
    this.broadcastQueue(tabId, { messages, held: this.writeQueue(tabQueueOwner(tabId), messages, held) })
  }
  // The queue is the tab's, but news of a task is only for the thread that delegated it. Its result stays unread there.
  private isStrayNews(tabId: string, { id, text }: WaitingMessage): boolean {
    if (!isTaskMessage(text)) return false
    const row = this.threadRow(tabId), task = newsAbout(id)?.task, parent = task && this.loopStore.getThreadById(task)?.parentThreadId
    return !row || !parent || (parent !== row.id && parent !== tasksFrom(row))
  }
  dropStrayNews(tabId: string) {
    const { messages } = this.queue(tabId)
    if (messages.some((m) => this.isStrayNews(tabId, m))) this.setQueue(tabId, messages)
  }
  addQueue(tabId: string, text: string, images: readonly ImageAttachment[], newWorktree: boolean, first = false): WaitingMessage {
    const msg: WaitingMessage = { id: crypto.randomUUID(), text, ...(images.length ? { images } : {}), ...(newWorktree ? { newWorktree } : {}) }
    const existing = this.queue(tabId).messages
    this.setQueue(tabId, first ? [msg, ...existing] : [...existing, msg]); return msg
  }
  putFirstKeyedQueue(project: string, key: string, messages: readonly QueuedMessage[], hold?: boolean) {
    const owner = keyedQueueOwner(project, key), cur = this.loopStore.getQueue(owner)
    this.writeQueue(owner, [...messages, ...cur.messages], hold ?? cur.held)
  }
  removeQueue(tabId: string, id: string) {
    if (!this.findTab(tabId)) return
    const res = this.loopStore.removeQueueItem(tabQueueOwner(tabId), id)
    if (res === "empty") this.broadcastQueue(tabId, { messages: [], held: false }); else if (res === "updated") this.broadcastQueue(tabId)
  }
  threadFacts(tabId: string): CoreMessage[] {
    const news = threadNews(tabId, {}, this.thread(tabId)), { messages, held } = this.queue(tabId)
    if (messages.length || held) news.push(wireQueue(tabId, messages, held))
    return news
  }
}
