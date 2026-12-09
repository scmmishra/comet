import type { ProjectPart, RunSettings, TabInfo } from "@comet/protocol"
import type { Handlers, Send } from "../platform/handlers"
import { isProjectFolder, notAFolder } from "../engine/project/project-path"
import { isInside, removeWorktree, requireRemovable, worktreeLosses } from "../engine/git/worktrees"
import type { Sessions } from "./sessions"
import { keyedId, paneWidths, type ClosedTab } from "./state"
import type { Store } from "./store"
import type { WindowTerminals } from "./terminals"
import type { Transcripts } from "./transcripts"
import type { Turns } from "./turns"

/** How many closed tabs ⌘⇧T can bring back. The app keeps the drafts of as many (`CLOSED_DRAFTS`). */
const CLOSED_TABS = 10

type TabMessage = "tabs.save" | "tab.reopen" | "widths.save" | "worktree.check" | "worktree.remove"

export interface TabHooks {
  /** A tab closed, so what runs for it can stop. */
  readonly tabClosed: (tabId: string) => void
  /** A worktree is about to be deleted, so what runs in its folders stops. */
  readonly worktreeGoing: (root: string) => void
  /** Refreshes a project's Space card when an inactive project tab becomes active after a turn ended. */
  readonly stale?: (project: string, part: ProjectPart) => void
}

interface ClientHydration {
  readonly hydrated: Set<string>
  pending: string[]
  timer?: ReturnType<typeof setTimeout>
  active: number
  readonly waiters: (() => void)[]
}

/** The window's tabs as the app lists them: what each client is sent, and what a save starts, ends and keeps. */
export class Tabs {
  private readonly clients = new Map<Send, ClientHydration>()

  readonly handlers: Handlers<TabMessage> = {
    "tabs.save": ({ tabs, active }, reply) => this.save(tabs, active, reply),
    "tab.reopen": (_, reply) => this.reopen(reply),
    "widths.save": ({ widths }) => this.store.update({ widths: paneWidths(widths) }),
    "worktree.check": async ({ tabId }, reply) => reply({ type: "worktree.losses", tabId, ...(await worktreeLosses((await this.requireRemovable(tabId)).project)) }),
    "worktree.remove": async ({ tabId }, reply) => {
      await this.removeWorktree(tabId)
      reply({ type: "worktree.removed", tabId })
    },
  }

  constructor(
    private readonly store: Store,
    private readonly sessions: Sessions,
    private readonly turns: Turns,
    private readonly transcripts: Transcripts,
    private readonly terminals: WindowTerminals,
    private readonly hooks: TabHooks,
    private readonly staleSpace = new Set<string>(),
  ) {}

  /**
   * Sends a client the window: pane widths, recent folders and tabs, every tab's session facts, and the active
   * tab's transcript immediately. Remaining background tabs hydrate on idle ticks or right when activated.
   */
  async greet(reply: Send) {
    const { widths, tabs } = this.store.saved
    reply({ type: "widths", widths })
    this.send(reply)
    // Every tab's session goes before the first transcript is read, so no started tab shows the start screen meanwhile.
    for (const tab of tabs) for (const fact of this.store.threadFacts(tab.id)) reply(fact)
    const front = this.store.activeTab() ?? tabs[0]
    const rest = (front ? tabs.filter((other) => other.id !== front.id) : tabs).map((tab) => tab.id)
    const state: ClientHydration = { hydrated: new Set(), pending: rest, active: 0, waiters: [] }
    this.clients.set(reply, state)
    if (front) await this.hydrateOne(reply, state, front.id)
    if (this.clients.get(reply) === state) this.schedulePrefetch(reply, state)
  }

  /** Resolves once all background tabs queued by `greet(reply)` have finished hydrating or closed. */
  whenHydrated(reply: Send): Promise<void> {
    const state = this.clients.get(reply)
    if (!state || (!state.pending.length && !state.timer && state.active === 0)) return Promise.resolve()
    return new Promise((resolve) => state.waiters.push(resolve))
  }

  forgetClient(reply: Send) {
    const state = this.clients.get(reply)
    if (!state) return
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
    state.pending = []
    this.clients.delete(reply)
    for (const resolve of state.waiters.splice(0)) resolve()
  }

  close() {
    for (const reply of [...this.clients.keys()]) this.forgetClient(reply)
  }

  private async hydrateOne(reply: Send, state: ClientHydration, tabId: string) {
    if (!this.store.findTab(tabId) || state.hydrated.has(tabId)) return
    state.hydrated.add(tabId)
    state.pending = state.pending.filter((id) => id !== tabId)
    state.active += 1
    try {
      await this.transcripts.show(tabId, reply)
    } finally {
      state.active -= 1
      this.notifyDone(reply, state)
    }
  }

  private schedulePrefetch(reply: Send, state: ClientHydration) {
    if (this.clients.get(reply) !== state) return
    if (state.timer || !state.pending.length) {
      this.notifyDone(reply, state)
      return
    }
    state.timer = setTimeout(() => {
      state.timer = undefined
      if (this.clients.get(reply) !== state) return
      const nextId = state.pending.shift()
      if (!nextId) {
        this.notifyDone(reply, state)
        return
      }
      void this.hydrateOne(reply, state, nextId).then(() => {
        if (this.clients.get(reply) === state) this.schedulePrefetch(reply, state)
      })
    }, 0)
    state.timer.unref?.()
  }

  private notifyDone(reply: Send, state: ClientHydration) {
    if (this.clients.get(reply) !== state) return
    if (!state.pending.length && !state.timer && state.active === 0) {
      for (const resolve of state.waiters.splice(0)) resolve()
    }
  }

  /**
   * Sends a client the tabs as they are saved, after the recent folders. With no tab saved it opens one in a
   * recent folder, so it needs the folders that are still there.
   */
  private send(reply: Send) {
    const { tabs, active } = this.store.saved
    reply({ type: "recent", projects: this.store.recent() })
    reply({ type: "tabs", tabs, active })
  }

  /**
   * Offers the app the tab closed last whose folder is still there, as ⌘⇧T asks. Its terminals ended when it
   * closed, so it comes back without them. The app adds it and saves, and the save gives it its thread back.
   */
  private reopen(reply: Send) {
    const found = this.store.saved.closed.findLast(({ tab }) => isProjectFolder(tab.project))
    if (!found) return
    const { tab, index } = found
    reply({ type: "tab.reopened", tab: { ...tab, terminals: [], ...(tab.terminals.some((terminal) => terminal.id === tab.panelActive) ? { panelActive: undefined } : {}) }, index })
  }

  /**
   * Takes the app's tabs. A tab it knows stays in the folder it is in. A new tab whose folder is not there
   * is left out, and the app hears of it and goes back to the tabs that were saved. A tab that opened a
   * folder makes it the most recent. A tab that changed its agent starts its session there, and hands its
   * thread there once the thread has started. A tab that closed ends its shells and its session, which first
   * hands its thread the messages it never read. A tab that was closed and is listed again takes its thread and
   * layout back.
   */
  private save(listed: readonly TabInfo[], front: string | undefined, reply: Send) {
    const kept = new Set(listed.map((tab) => tab.id))
    for (const tab of this.store.saved.tabs) if (!kept.has(tab.id)) this.sessions.close(tab.id)
    const { saved } = this.store
    const before = new Map(saved.tabs.map((tab) => [tab.id, tab]))
    const known = new Map([...saved.closed.map(({ tab }) => [tab.id, tab] as const), ...before])
    const placed = listed.map((tab) => ({ ...tab, project: known.get(tab.id)?.project ?? tab.project }))
    const refused = placed.filter((tab) => !before.has(tab.id) && !isProjectFolder(tab.project))
    const tabs = placed.filter((tab) => !refused.includes(tab))
    const active = refused.some((tab) => tab.id === front) ? saved.active : front
    const now = new Set(tabs.map((tab) => tab.id))
    const closing = saved.tabs.flatMap((tab, index): ClosedTab[] => (now.has(tab.id) ? [] : [{ tab, index, thread: saved.threads[tab.id], layout: saved.layouts[tab.id] }]))
    const back = saved.closed.filter(({ tab }) => now.has(tab.id) && !before.has(tab.id))
    const listedOf = <T>(byTab: Readonly<Record<string, T>>) => Object.fromEntries(Object.entries(byTab).filter(([id]) => now.has(id)))
    const threads = listedOf(saved.threads)
    const layouts = listedOf(saved.layouts)
    // A plugin thread outlives its tab under its key, so opening the key again resumes it. A tab that comes back shows it again.
    const keyed = { ...saved.keyed }
    for (const { tab, thread } of closing) if (thread?.key) keyed[keyedId(tab.project, thread.key)] = thread
    for (const { tab, thread, layout } of back) {
      // Another tab may have run a plugin's thread on since this one closed.
      const newest = thread?.key ? (this.store.keyedThread(tab.project, thread.key) ?? thread) : thread
      if (newest) threads[tab.id] = newest
      if (layout) layouts[tab.id] = layout
      if (thread?.key) delete keyed[keyedId(tab.project, thread.key)]
    }
    const closed = [...saved.closed.filter((found) => !back.includes(found)), ...closing].slice(-CLOSED_TABS)
    this.store.update({ tabs, active, threads, layouts, closed, keyed })

    for (const tab of tabs) {
      const old = before.get(tab.id)
      if (old && old.agent !== tab.agent) this.sessions.leaveAgent(tab.id, old)
      else if (old && !sameRunSettings(old, tab)) this.sessions.configure(tab)
    }
    for (const { tab } of closing) {
      for (const state of this.clients.values()) {
        state.hydrated.delete(tab.id)
        state.pending = state.pending.filter((id) => id !== tab.id)
      }
      if (!tabs.some((remaining) => remaining.project === tab.project)) {
        this.staleSpace.delete(tab.project)
      }
      this.turns.forget(tab.id)
      this.hooks.tabClosed(tab.id)
    }
    const frontProject = (this.store.activeTab() ?? tabs[0])?.project
    if (frontProject && this.staleSpace.delete(frontProject)) this.hooks.stale?.(frontProject, "space")
    const opened = tabs.filter((tab) => !before.has(tab.id)).map((tab) => tab.project)
    if (opened.length) this.store.remember(opened)
    this.terminals.retain()
    for (const { tab } of back) {
      for (const fact of this.store.threadFacts(tab.id)) reply(fact)
      const state = this.clients.get(reply)
      state?.hydrated.add(tab.id)
      void this.transcripts.show(tab.id, reply)
    }
    if (active) {
      for (const [clientReply, state] of this.clients) {
        if (state.pending.includes(active)) void this.hydrateOne(clientReply, state, active)
      }
    }
    if (!refused.length) return
    this.send(reply)
    throw notAFolder(refused[0]!.project)
  }

  /**
   * Removes the worktree a tab works in, once no other tab works there. The tab's session, its shells and the
   * folder's commands end first, so nothing of Comet's writes there. The app closes the tab after.
   */
  private async removeWorktree(tabId: string) {
    const { project, root } = await this.requireRemovable(tabId)
    this.sessions.close(tabId)
    this.terminals.retain(tabId)
    this.hooks.worktreeGoing(root)
    await removeWorktree(project)
  }

  /** The folder of a tab whose worktree may go. It throws while another tab works in that worktree, or in a repo inside it. */
  private async requireRemovable(tabId: string): Promise<{ readonly project: string; readonly root: string }> {
    const project = this.store.projectOf(tabId)
    const { root } = await requireRemovable(project)
    const other = this.store.saved.tabs.find((tab) => tab.id !== tabId && isInside(root, tab.project))
    if (other) throw new Error(`Close the other tabs in this worktree first. One works in ${other.project}.`)
    return { project, root }
  }
}

/** Whether two tabs on one agent run the same way, so a save can skip reconfiguring a session. */
const sameRunSettings = (a: RunSettings, b: RunSettings) => a.model === b.model && a.effort === b.effort && !!a.fast === !!b.fast && a.permissionMode === b.permissionMode
