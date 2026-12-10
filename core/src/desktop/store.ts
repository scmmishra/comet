import type { AgentId, CoreMessage, PermissionMode, PluginLayout, TabInfo } from "@comet/protocol"
import { LoopStore, type MirroredThreadMeta, type UpdateThreadPatch } from "../engine/store"
import { checkoutRoot, mainCheckout, samePath } from "../engine/git/worktrees"
import { isProjectFolder, requireProjectFolder } from "../engine/project/project-path"
import type { Send } from "../platform/handlers"
import { loadAndMigrateWindowState } from "./migrate"
import { saveWindowState, saveWindowStateAsync, tabQueueOwner, windowStatePath, type Handoff, type TabThread, type WaitingMessage, type WindowState } from "./state"

const MAX_RECENT = 20
export const SAVE_DEBOUNCE_MS = 100

export interface StoreHooks {
  readonly broadcast: Send
  readonly loopStore: LoopStore
  readonly tabsChanged: () => void
  readonly threadShown: (tabId: string, threadKey: string | undefined) => void
}

export const publicSessionId = (row: Pick<MirroredThreadMeta, "id" | "nativeSessionId" | "replayReason">): string | undefined =>
  row.nativeSessionId ?? (row.replayReason ? row.id : undefined)

export function rowToTabThread(row: MirroredThreadMeta | undefined): TabThread {
  if (!row) return {}
  const sessionId = publicSessionId(row)
  return {
    id: row.id,
    ...(sessionId ? { sessionId } : {}),
    ...(row.driver ? { agent: row.driver } : {}),
    ...(row.threadStartSha ? { threadStart: row.threadStartSha } : {}),
    ...(row.turnFromSha ? { turnFrom: row.turnFromSha } : {}),
    ...(row.turnToSha ? { turnTo: row.turnToSha } : {}),
    ...(row.context ? { context: row.context } : {}),
    ...(row.branch ? { branch: row.branch } : {}),
    ...(row.pluginKey ? { key: row.pluginKey } : {}),
    ...(row.rewind ? { rewind: row.rewind } : {}),
    ...(row.movedAtMsgId ? { movedAt: row.movedAtMsgId } : {}),
    ...(row.handoff ? { handoff: row.handoff } : {}),
  }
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

  get saved(): WindowState {
    return this.state
  }

  update(change: Partial<WindowState>) {
    this.state = { ...this.state, ...change }
    this.dirty = true
    this.generation++
    this.scheduleSave()
    if (!change.tabs) return
    for (const id of this.shown.keys()) if (!this.findTab(id)) this.shown.delete(id)
    for (const project of this.staleSpace) if (!this.state.tabs.some((tab) => tab.project === project)) this.staleSpace.delete(project)
    this.hooks.tabsChanged()
  }

  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
    }
    this.generation++
    if (!this.dirty && !this.saving) return
    this.dirty = false
    saveWindowState(this.path, this.state)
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
          await saveWindowStateAsync(this.path, snapshot)
        } catch {
        }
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

  frontTab(): TabInfo | undefined {
    return this.activeTab() ?? this.state.tabs[0]
  }

  markSpaceStale(project: string) {
    this.staleSpace.add(project)
  }

  clearSpaceStale(project: string) {
    this.staleSpace.delete(project)
  }

  takeSpaceStale(project: string): boolean {
    return this.staleSpace.delete(project)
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

  renameTab(tabId: string, title: string) {
    if (!this.findTab(tabId)) return
    this.update({ tabs: this.state.tabs.map((tab) => (tab.id === tabId ? { ...tab, title } : tab)) })
  }

  setTabMode(tabId: string, permissionMode: PermissionMode) {
    if (!this.findTab(tabId)) return
    this.update({ tabs: this.state.tabs.map((tab) => (tab.id === tabId ? { ...tab, permissionMode } : tab)) })
  }

  recent() {
    return this.state.recent.filter(isProjectFolder)
  }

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

  threadIdOf(tabId: string): string | undefined {
    const id = this.state.tabThreads[tabId]
    if (!id) return undefined
    return this.loopStore.getThreadById(id) ? id : undefined
  }

  ensureThreadId(tabId: string): string {
    const existing = this.threadIdOf(tabId)
    if (existing) return existing
    const tab = this.tab(tabId)
    const id = this.loopStore.createThread({ project: tab.project })
    this.update({ tabThreads: { ...this.state.tabThreads, [tabId]: id } })
    return id
  }

  thread(tabId: string): TabThread {
    const id = this.state.tabThreads[tabId]
    return id ? rowToTabThread(this.loopStore.getThreadById(id)) : {}
  }

  threadRow(tabId: string): MirroredThreadMeta | undefined {
    const id = this.state.tabThreads[tabId]
    return id ? this.loopStore.getThreadById(id) : undefined
  }

  agentOf(tabId: string): AgentId {
    return this.thread(tabId).agent ?? this.tab(tabId).agent
  }

  handoffOf(tabId: string): Handoff | undefined {
    return this.thread(tabId).handoff
  }

  threadKeyOf(tabId: string): string | undefined {
    return this.thread(tabId).key
  }

  watch(tabId: string): () => boolean {
    const shown = this.shown.get(tabId) ?? Symbol()
    this.shown.set(tabId, shown)
    return () => !!this.findTab(tabId) && this.shown.get(tabId) === shown
  }

  findTabShowingKey(project: string, key: string): TabInfo | undefined {
    return this.state.tabs.find((found) => found.project === project && this.threadKeyOf(found.id) === key)
  }

  allThreads(): { readonly project: string; readonly tabId?: string; readonly threadId?: string; readonly thread: TabThread }[] {
    const { tabs, closed } = this.state
    return [
      ...tabs.map((tab) => {
        const threadId = this.threadIdOf(tab.id)
        return { project: tab.project, tabId: tab.id, threadId, thread: this.thread(tab.id) }
      }),
      ...closed.map(({ tab, threadId }) => ({
        project: tab.project,
        threadId,
        thread: threadId ? rowToTabThread(this.loopStore.getThreadById(threadId)) : {},
      })),
      ...this.loopStore.listKeyedThreads().map(({ project, thread }) => ({
        project,
        threadId: thread.id,
        thread: rowToTabThread(thread),
      })),
    ]
  }

  threadsIn(project: string) {
    const root = checkoutRoot(project) ?? project
    return this.allThreads().filter((kept) => samePath(checkoutRoot(kept.project) ?? kept.project, root))
  }

  updateThread(tabId: string, change: Partial<Omit<TabThread, "id">>) {
    if (!this.findTab(tabId) || this.loopStore.isClosed) return
    const mayEmitNews = changesThreadNews(change) || "key" in change
    const before = mayEmitNews ? this.thread(tabId) : undefined
    const id = this.ensureThreadId(tabId)
    const patch = toUpdatePatch(change)
    this.loopStore.updateThreadById(id, patch)
    if (!mayEmitNews) return
    const after = this.thread(tabId)
    for (const message of threadNews(tabId, before!, after)) this.hooks.broadcast(message)
    if (after.key !== before!.key) this.hooks.threadShown(tabId, after.key)
  }

  bindNativeSession(
    threadId: string,
    driver: AgentId,
    nativeSessionId: string,
    project: string,
    extra?: UpdateThreadPatch,
    forceBroadcast = false,
  ) {
    if (this.loopStore.isClosed) return
    const openTabs = this.state.tabs.filter((tab) => this.state.tabThreads[tab.id] === threadId)
    const beforeByTab = new Map(openTabs.map((tab) => [tab.id, this.thread(tab.id)] as const))
    this.loopStore.bindNativeSession(threadId, driver, nativeSessionId, project)
    if (extra) this.loopStore.updateThreadById(threadId, extra)
    for (const tab of openTabs) {
      const before = beforeByTab.get(tab.id)!
      const after = this.thread(tab.id)
      const news = threadNews(tab.id, before, after)
      if (forceBroadcast && !news.some((message) => message.type === "thread.session")) {
        news.push({ type: "thread.session", tabId: tab.id, sessionId: nativeSessionId, agent: driver })
      }
      for (const message of news) this.hooks.broadcast(message)
    }
  }

  bindThread(tabId: string, threadId: string | undefined) {
    if (!this.findTab(tabId)) return
    this.shown.set(tabId, Symbol())
    const before = this.thread(tabId)
    const nextTabThreads = { ...this.state.tabThreads }
    if (threadId) nextTabThreads[tabId] = threadId
    else delete nextTabThreads[tabId]
    this.update({ tabThreads: nextTabThreads })
    const after = this.thread(tabId)
    for (const message of threadNews(tabId, before, after)) this.hooks.broadcast(message)
    if (after.key !== before.key) this.hooks.threadShown(tabId, after.key)
  }

  broadcastQueue(tabId: string, snapshot?: { readonly messages: readonly WaitingMessage[]; readonly held: boolean }) {
    const current = snapshot ?? this.loopStore.getQueue(tabQueueOwner(tabId))
    this.hooks.broadcast({
      type: "queue",
      tabId,
      messages: current.messages.map(({ newWorktree: _, ...message }) => message),
      held: current.held,
    })
  }

  threadFacts(tabId: string): CoreMessage[] {
    const news = threadNews(tabId, {}, this.thread(tabId))
    const { messages, held } = this.loopStore.getQueue(tabQueueOwner(tabId))
    if (messages.length || held) {
      news.push({
        type: "queue",
        tabId,
        messages: messages.map(({ newWorktree: _, ...message }) => message),
        held,
      })
    }
    return news
  }
}

function toUpdatePatch(change: Partial<Omit<TabThread, "id">>): UpdateThreadPatch {
  return {
    ...("sessionId" in change ? { nativeSessionId: change.sessionId ?? null } : {}),
    ...("agent" in change ? { driver: change.agent ?? null } : {}),
    ...("threadStart" in change ? { threadStart: change.threadStart ?? null } : {}),
    ...("turnFrom" in change ? { turnFrom: change.turnFrom ?? null } : {}),
    ...("turnTo" in change ? { turnTo: change.turnTo ?? null } : {}),
    ...("context" in change ? { context: change.context ?? null } : {}),
    ...("branch" in change ? { branch: change.branch ?? null } : {}),
    ...("key" in change ? { pluginKey: change.key ?? null } : {}),
    ...("rewind" in change ? { rewind: change.rewind ?? null } : {}),
    ...("movedAt" in change ? { movedAtMsgId: change.movedAt ?? null } : {}),
    ...("handoff" in change ? { handoff: change.handoff ?? null } : {}),
  }
}

const THREAD_NEWS_FIELDS = ["branch", "sessionId", "agent"] as const satisfies readonly (keyof TabThread)[]

const changesThreadNews = (change: Partial<Omit<TabThread, "id">>): boolean => THREAD_NEWS_FIELDS.some((field) => field in change)

function threadNews(tabId: string, before: TabThread, thread: TabThread): CoreMessage[] {
  const news: CoreMessage[] = []
  if (thread.branch !== before.branch) news.push({ type: "thread.branch", tabId, ...(thread.branch ? { branch: thread.branch } : {}) })
  if (thread.sessionId !== before.sessionId || thread.agent !== before.agent) {
    news.push({
      type: "thread.session",
      tabId,
      ...(thread.sessionId ? { sessionId: thread.sessionId, ...(thread.agent ? { agent: thread.agent } : {}) } : {}),
    })
  }
  return news
}
