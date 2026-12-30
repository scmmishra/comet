import type { ProjectPart, TabInfo, ThreadItem, ThreadRow } from "@comet/protocol"
import type { Handlers, Send } from "../platform/handlers"
import { cannotOpen, isProjectFolder } from "../engine/project/project-path"
import { isInside } from "../platform/checkouts"
import { removeWorktree, requireRemovable, worktreeLosses } from "../engine/git/worktrees"
import { savedMode } from "./plan-mode"
import type { Sessions } from "./sessions"
import { sameRunSettings, type ClosedTab } from "./state"
import type { Store } from "./store"
import type { Transcripts } from "./transcripts"

const CLOSED_TABS = 10
const GONE = "The agent no longer has this thread."
const sameTabs = (a: readonly TabInfo[], b: readonly TabInfo[]) => a.length === b.length && a.every((t, i) => JSON.stringify(t) === JSON.stringify(b[i]))

export interface TabHooks {
  readonly tabClosed: (tabId: string) => void; readonly projectClosed?: (project: string) => void; readonly worktreeGoing: (root: string) => void; readonly stale?: (project: string, part: ProjectPart) => void
  readonly knowsPlanMode?: (reply: Send) => boolean
  // Seeds the rows the client's live row patches count from with the whole thread, when the client gets only a page of it.
  readonly seedRows?: (reply: Send, tabId: string, items: readonly ThreadItem[]) => readonly ThreadRow[] | undefined
}
// `pending` holds the tabs a client gets once they come to the front. A client that asks for each history has none.
// `hydrated` keeps the turns each tab's first page was asked with, so a resume can send that page again.
interface ClientHydration { readonly hydrated: Map<string, number | undefined>; readonly pending: Set<string>; readonly inFlight: Map<string, Promise<void>>; readonly asks: boolean }

export class Tabs {
  private readonly clients = new Map<Send, ClientHydration>()
  // Settles with whether the resume read its thread.
  private readonly resuming = new Map<string, Promise<boolean>>()
  readonly handlers: Handlers<"tabs.save" | "thread.load" | "thread.older" | "tab.reopen" | "worktree.check" | "worktree.remove"> = {
    "tabs.save": ({ tabs, active }, reply) => this.save(tabs, active, reply),
    "thread.load": ({ tabId, turns }, reply) => this.load(tabId, reply, turns),
    "thread.older": ({ tabId, before }, reply) => { this.store.tab(tabId); reply(this.transcripts.older(tabId, before)) },
    "tab.reopen": (_, reply) => {
      const found = this.store.saved.closed.findLast(({ tab }) => isProjectFolder(tab.project))
      if (!found) return
      const { tab, index } = found
      reply({ type: "tab.reopened", tab: { ...tab, terminals: [], ...(tab.terminals.some((t) => t.id === tab.panelActive) ? { panelActive: undefined } : {}) }, index })
    },
    "worktree.check": async ({ tabId }, reply) => {
      const project = this.store.projectOf(tabId), { root } = await requireRemovable(project)
      this.requireFree(tabId, root)
      reply({ type: "worktree.losses", tabId, ...(await worktreeLosses(project)) })
    },
    "worktree.remove": async ({ tabId }, reply) => {
      const project = this.store.projectOf(tabId), worktree = await requireRemovable(project), { root } = worktree
      // Checked once Git has answered, in the same step that closes the rest, so nothing can start in between. From then on nothing can start there.
      this.requireFree(tabId, root)
      this.sessions.closeWorktreeTab(tabId, root); this.sessions.closeIn(root); this.retainTerminals(tabId); this.hooks.worktreeGoing(root); this.hooks.projectClosed?.(project)
      await removeWorktree(worktree); this.closeTab(tabId)
      // A client from before the core closed the tab closes it on this.
      reply({ type: "worktree.removed", tabId })
    },
  }
  constructor(
    private readonly store: Store, private readonly sessions: Sessions,
    private readonly transcripts: Transcripts, private readonly retainTerminals: (leaving?: string) => void, private readonly hooks: TabHooks,
  ) {}

  async greet(reply: Send, asks = false) {
    const { tabs } = this.store.saved, front = asks ? undefined : this.store.frontTab()
    this.send(reply)
    for (const tab of tabs) {
      for (const fact of this.store.threadFacts(tab.id)) reply(fact)
      // Background tabs load their transcript lazily, so send their live turn state and pending approvals now.
      if (tab.id !== front?.id) this.sessions.catchUp(tab.id, reply, true)
    }
    const pending = asks ? [] : (front ? tabs.filter((o) => o.id !== front.id) : tabs).map((t) => t.id)
    const state: ClientHydration = { hydrated: new Map(), pending: new Set(pending), inFlight: new Map(), asks }
    this.clients.set(reply, state)
    if (front) await this.hydrateOne(reply, state, front.id)
  }
  async whenSettled(reply: Send) { const s = this.clients.get(reply); if (s?.inFlight.size) await Promise.all([...s.inFlight.values()]) }
  forgetClient(reply: Send) { this.clients.get(reply)?.pending.clear(); this.clients.delete(reply) }
  close() { for (const reply of [...this.clients.keys()]) this.forgetClient(reply) }
  async hydrateAll(reply: Send) {
    const state = this.clients.get(reply); if (!state) return
    await this.whenSettled(reply)
    for (const tabId of [...state.pending]) { if (this.clients.get(reply) !== state) return; await this.hydrateOne(reply, state, tabId) }
    await this.whenSettled(reply)
  }
  private load(tabId: string, reply: Send, turns?: number): Promise<void> | undefined {
    this.store.tab(tabId)
    const state = this.clients.get(reply)
    return state && this.hydrateOne(reply, state, tabId, turns)
  }
  private hydrateOne(reply: Send, state: ClientHydration, tabId: string, turns?: number): Promise<void> {
    const existing = state.inFlight.get(tabId); if (existing) return existing
    if (!this.store.findTab(tabId) || state.hydrated.has(tabId)) return Promise.resolve()
    state.hydrated.set(tabId, turns); state.pending.delete(tabId)
    const merge = (items: readonly ThreadItem[]) => this.sessions.mergeLiveItems(tabId, items)
    const seed = this.hooks.seedRows
    const page = turns === undefined ? undefined : { turns, live: () => this.sessions.liveItemIds(tabId), ...(seed ? { rows: (items: readonly ThreadItem[]) => seed(reply, tabId, items) } : {}) }
    // A client that asks waits for an answer, so it gets one for an empty thread too.
    const show = () => this.transcripts.show(tabId, reply, merge, state.asks || this.sessions.hasLive(tabId), page)
      .then(() => { if (this.clients.get(reply) === state && this.store.findTab(tabId)) { this.sessions.catchUp(tabId, reply); void this.sessions.catchUpWithAgent(tabId) } })
    // A load that comes while a resume reads waits for it. It would otherwise read the agent's history a second time,
    // and the bind would drop what it read. A resume that fails answers the client that sent it.
    const resuming = this.resuming.get(tabId)
    const shown = resuming ? resuming.then((read) => (read ? show() : void state.hydrated.delete(tabId))) : show()
    const running = shown.finally(() => { if (state.inFlight.get(tabId) === running) state.inFlight.delete(tabId) })
    state.inFlight.set(tabId, running); return running
  }
  async resumed(tabId: string, reply: Send) {
    const reading = this.transcripts.readOrThrow(tabId).then((items) => {
      // The first turn of a thread another tab runs may have saved nothing yet.
      if (!items.length && !this.sessions.hasLive(tabId)) throw new Error(GONE)
      return items
    })
    if (await this.resend(tabId, reply, reading)) { this.transcripts.fillContext(tabId); void this.sessions.catchUpWithAgent(tabId) }
  }
  /** Sends the thread again to the clients that hold it, once what it already sent them is no longer what the thread says. */
  async reload(tabId: string, reply: Send) {
    // A page still on its way was read before the change. A tab the Mac has yet to bring to the front is read then.
    await Promise.all([...this.clients.values()].map((state) => state.inFlight.get(tabId)))
    await this.resend(tabId, reply, this.transcripts.readOrThrow(tabId), (state) => !state.pending.has(tabId))
  }
  // A client that does not ask gets the thread whole. A client that asks gets nothing until it loads the tab, and
  // then the first page. One that held the tab before gets the first page again, with the turns it asked for.
  private async resend(tabId: string, reply: Send, reading: Promise<readonly ThreadItem[]>, wants: (state: ClientHydration) => boolean = () => true): Promise<boolean> {
    const still = this.store.watch(tabId), read = reading.then(() => true, () => false)
    this.resuming.set(tabId, read)
    const holders: { readonly client: Send; readonly state: ClientHydration; readonly turns?: number }[] = []
    for (const [client, state] of this.clients) {
      if (!state.asks || !state.hydrated.has(tabId)) continue
      holders.push({ client, state, turns: state.hydrated.get(tabId) }); state.hydrated.delete(tabId); state.inFlight.delete(tabId)
    }
    // A message sent while the thread was read may have started its session.
    const show = (client: Send, items: readonly ThreadItem[]) => { client(this.transcripts.message(tabId, this.sessions.mergeLiveItems(tabId, items))); this.sessions.catchUp(tabId, client) }
    const whole = (items: readonly ThreadItem[]) => { for (const [client, state] of this.clients) if (!state.asks && wants(state)) show(client, items) }
    const current = () => { if (this.resuming.get(tabId) === read) this.resuming.delete(tabId); return still() }
    const loadAgain = () => { for (const { client, state, turns } of holders) if (this.clients.get(client) === state) void this.hydrateOne(client, state, tabId, turns) }
    let items: readonly ThreadItem[]
    // If the tab got another thread meanwhile, a send for that one found no holders, so these load what the tab shows now.
    try { items = await reading } catch (error) {
      if (!current()) { loadAgain(); return false }
      whole([])
      for (const { client, state, turns } of holders) { state.hydrated.set(tabId, turns); show(client, []) }
      reply(this.transcripts.unreadable(tabId, error))
      return false
    }
    if (!current()) { loadAgain(); return false }
    whole(items)
    // A client that has the thread whole need not read it again once the tab comes to the front.
    for (const state of this.clients.values()) if (wants(state)) state.pending.delete(tabId)
    loadAgain()
    return true
  }
  private send(reply: Send) { const { tabs, active } = this.store.saved; reply({ type: "recent", projects: this.store.recent() }); reply({ type: "tabs", tabs, active }) }

  private save(listed: readonly TabInfo[], front: string | undefined, reply: Send) {
    const ls = this.store.loopStore, { saved } = this.store, before = new Map(saved.tabs.map((t) => [t.id, t]))
    const known = new Map([...saved.closed.map(({ tab }) => [tab.id, tab] as const), ...before])
    const knowsPlan = this.hooks.knowsPlanMode?.(reply) ?? true
    const placed = listed.map((t) => {
      const held = known.get(t.id)
      // An iPhone sends no `panelTabs`, since it draws no pane. What only the pane shows stays as the Mac saved it.
      const { panelTabs = held?.panelTabs, pages = t.panelTabs ? undefined : held?.pages } = t
      return { ...t, project: held?.project ?? t.project, permissionMode: knowsPlan ? t.permissionMode : savedMode(t, held), ...(panelTabs ? { panelTabs } : {}), ...(pages ? { pages } : {}) }
    })
    const refused = placed.filter((t) => !before.has(t.id) && !isProjectFolder(t.project))
    const tabs = placed.filter((t) => !refused.includes(t)), active = refused.some((t) => t.id === front) ? saved.active : front, now = new Set(tabs.map((t) => t.id))
    const closing: ClosedTab[] = saved.tabs.flatMap((tab, index) =>
      now.has(tab.id) ? [] : [{ tab, index, ...(saved.tabThreads[tab.id] ? { threadId: saved.tabThreads[tab.id] } : {}), ...(saved.layouts[tab.id] ? { layout: saved.layouts[tab.id] } : {}) }],
    )
    const back = saved.closed.filter(({ tab }) => now.has(tab.id) && !before.has(tab.id))
    const pick = <T>(m: Readonly<Record<string, T>>) => Object.fromEntries(Object.entries(m).filter(([id]) => now.has(id)))
    const tabThreads = pick(saved.tabThreads), layouts = pick(saved.layouts)
    this.sessions.close(...closing.map(({ tab }) => tab.id))
    for (const { tab, threadId } of closing) {
      const row = threadId ? ls.getThreadById(threadId) : undefined
      if (row?.pluginKey) ls.setKeyedThread(tab.project, row.pluginKey, row.id)
    }
    for (const { tab, threadId, layout } of back) {
      const oldRow = threadId ? ls.getThreadById(threadId) : undefined
      if (oldRow?.pluginKey) {
        const keptId = ls.takeKeyedThread(tab.project, oldRow.pluginKey)?.id
        const other = keptId ? undefined : tabs.find((o) => o.id !== tab.id && o.project === tab.project && tabThreads[o.id] && ls.getThreadById(tabThreads[o.id]!)?.pluginKey === oldRow.pluginKey)
        tabThreads[tab.id] = keptId ?? (other && tabThreads[other.id]) ?? oldRow.id
      } else if (threadId) tabThreads[tab.id] = threadId
      if (layout) layouts[tab.id] = layout
    }
    const allClosed = [...saved.closed.filter((f) => !back.includes(f)), ...closing]
    const closed = allClosed.slice(-CLOSED_TABS), aged = allClosed.slice(0, -CLOSED_TABS).flatMap((e) => e.threadId ?? [])
    if (aged.length) {
      const kept = new Set([...Object.values(tabThreads), ...closed.map((e) => e.threadId), ...ls.listKeyedThreads().map(({ thread }) => thread.id)])
      for (const id of aged) if (!kept.has(id)) ls.deleteQueue(id)
    }
    this.store.update({ tabs, active, tabThreads, layouts, closed })
    for (const tab of tabs) {
      const old = before.get(tab.id)
      if (old && old.agent !== tab.agent) this.sessions.leaveAgent(tab.id, old)
      else if (old && !sameRunSettings(old, tab)) this.sessions.configure(tab)
    }
    for (const { tab } of closing) {
      for (const s of this.clients.values()) { s.hydrated.delete(tab.id); s.pending.delete(tab.id) }
      this.hooks.tabClosed(tab.id)
    }
    const frontProject = this.store.frontTab()?.project, opened = tabs.filter((t) => !before.has(t.id)).map((t) => t.project)
    if (frontProject && this.store.takeSpaceStale(frontProject)) this.hooks.stale?.(frontProject, "space")
    if (opened.length) this.store.remember(opened)
    this.retainTerminals()
    for (const { tab } of back) {
      for (const fact of this.store.threadFacts(tab.id)) reply(fact)
      this.clients.get(reply)?.hydrated.set(tab.id, undefined); void this.transcripts.show(tab.id, reply, (items) => this.sessions.mergeLiveItems(tab.id, items)).then(() => this.sessions.catchUp(tab.id, reply))
    }
    if (active !== saved.active || !sameTabs(tabs, saved.tabs)) this.mirror(reply, [...tabs.filter((t) => !before.has(t.id)), ...back.map(({ tab }) => tab)])
    if (active && active !== saved.active) void this.sessions.catchUpWithAgent(active)
    if (active) { this.sessions.flush(active); for (const [c, s] of this.clients) if (s.pending.has(active)) void this.hydrateOne(c, s, active) }
    if (refused.length) { this.send(reply); throw cannotOpen(refused[0]!.project) }
  }

  // For a tab whose folder Comet removed. The client that asked for that may be gone by now, so the core closes the tab itself and tells every client.
  private closeTab(tabId: string) {
    const { tabs, active } = this.store.saved, index = tabs.findIndex((t) => t.id === tabId), left = tabs.filter((t) => t.id !== tabId)
    if (index >= 0) this.save(left, active === tabId ? left[Math.max(0, index - 1)]?.id : active, () => {})
  }

  // Every client shows the same tabs, so a save from one reaches the others. A tab new to a client waits to load until it is in front.
  private mirror(from: Send, opened: readonly TabInfo[]) {
    for (const [other, state] of this.clients) {
      if (other === from) continue
      for (const tab of opened) if (!state.asks && !state.hydrated.has(tab.id)) state.pending.add(tab.id)
      this.send(other)
      for (const tab of opened) {
        for (const fact of this.store.threadFacts(tab.id)) other(fact)
        this.sessions.catchUp(tab.id, other, true)
      }
    }
  }

  private requireFree(tabId: string, root: string) {
    const other = this.store.saved.tabs.find((t) => t.id !== tabId && isInside(root, t.project))
    if (other) throw new Error(`Close the other tabs in this worktree first. One works in ${other.project}.`)
    this.sessions.requireFree(tabId, root)
  }
}
