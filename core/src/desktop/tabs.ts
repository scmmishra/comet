import type { ProjectPart, RunSettings, TabInfo } from "@comet/protocol"
import type { LoopStore } from "../engine/store"
import type { Handlers, Send } from "../platform/handlers"
import { isProjectFolder, notAFolder } from "../engine/project/project-path"
import { isInside, removeWorktree, requireRemovable, worktreeLosses } from "../engine/git/worktrees"
import type { Queue } from "./queue"
import type { Sessions } from "./sessions"
import { paneWidths, type ClosedTab } from "./state"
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
  readonly pending: Set<string>
  readonly inFlight: Map<string, Promise<void>>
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
    private readonly loopStore: LoopStore,
    private readonly queue: Queue,
    private readonly staleSpace = new Set<string>(),
  ) {}

  /**
   * Sends a client the window: pane widths, recent folders and tabs, every tab's session facts, and the active
   * tab's transcript immediately. Remaining background tabs stay unhydrated until activated or explicitly requested.
   */
  async greet(reply: Send) {
    const { widths, tabs } = this.store.saved
    reply({ type: "widths", widths })
    this.send(reply)
    // Every tab's session goes before the first transcript is read, so no started tab shows the start screen meanwhile.
    for (const tab of tabs) for (const fact of this.store.threadFacts(tab.id)) reply(fact)
    const front = this.store.activeTab() ?? tabs[0]
    const rest = (front ? tabs.filter((other) => other.id !== front.id) : tabs).map((tab) => tab.id)
    const state: ClientHydration = { hydrated: new Set(), pending: new Set(rest), inFlight: new Map() }
    this.clients.set(reply, state)
    if (front) await this.hydrateOne(reply, state, front.id)
  }

  /** Resolves once any already-started hydrations (e.g. from activation or `greet`) have settled. */
  async whenSettled(reply: Send): Promise<void> {
    const state = this.clients.get(reply)
    if (!state || !state.inFlight.size) return
    await Promise.all([...state.inFlight.values()])
  }

  /** Hydrates all remaining background tabs for `reply` on demand (used by tests and explicit bulk loads). */
  async hydrateAll(reply: Send): Promise<void> {
    const state = this.clients.get(reply)
    if (!state) return
    await this.whenSettled(reply)
    for (const tabId of [...state.pending]) {
      if (this.clients.get(reply) !== state) return
      await this.hydrateOne(reply, state, tabId)
    }
    await this.whenSettled(reply)
  }

  forgetClient(reply: Send) {
    const state = this.clients.get(reply)
    if (!state) return
    state.pending.clear()
    this.clients.delete(reply)
  }

  close() {
    for (const reply of [...this.clients.keys()]) this.forgetClient(reply)
  }

  private hydrateOne(reply: Send, state: ClientHydration, tabId: string): Promise<void> {
    const existing = state.inFlight.get(tabId)
    if (existing) return existing
    if (!this.store.findTab(tabId) || state.hydrated.has(tabId)) return Promise.resolve()
    state.hydrated.add(tabId)
    state.pending.delete(tabId)
    const running = Promise.resolve(this.transcripts.show(tabId, reply)).finally(() => {
      if (state.inFlight.get(tabId) === running) state.inFlight.delete(tabId)
    })
    state.inFlight.set(tabId, running)
    return running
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
    const closing = saved.tabs.flatMap((tab, index): ClosedTab[] =>
      now.has(tab.id)
        ? []
        : [
            {
              tab,
              index,
              ...(saved.tabThreads[tab.id] ? { threadId: saved.tabThreads[tab.id] } : {}),
              ...(saved.layouts[tab.id] ? { layout: saved.layouts[tab.id] } : {}),
            },
          ],
    )
    const back = saved.closed.filter(({ tab }) => now.has(tab.id) && !before.has(tab.id))
    const listedOf = <T>(byTab: Readonly<Record<string, T>>) => Object.fromEntries(Object.entries(byTab).filter(([id]) => now.has(id)))
    const tabThreads = listedOf(saved.tabThreads)
    const layouts = listedOf(saved.layouts)

    // A plugin thread outlives its tab under its key in LoopStore, so opening the key again resumes it.
    for (const { tab, threadId } of closing) {
      const row = threadId ? this.loopStore.getThreadById(threadId) : undefined
      if (row?.pluginKey) {
        this.loopStore.setKeyedThread(tab.project, row.pluginKey, row.id)
        this.queue.moveToKey(tab.id, tab.project, row.pluginKey, true)
      } else {
        this.queue.moveToClosed(tab.id)
      }
    }

    for (const { tab, threadId, layout } of back) {
      const oldRow = threadId ? this.loopStore.getThreadById(threadId) : undefined
      if (oldRow?.pluginKey) {
        // Another tab may have run a plugin's thread on since this one closed.
        const parked = this.loopStore.takeKeyedThread(tab.project, oldRow.pluginKey)
        if (parked) {
          tabThreads[tab.id] = parked.id
          this.queue.restoreFromKey(tab.project, oldRow.pluginKey, tab.id)
        } else {
          const shownElsewhere = tabs.find((other) => other.id !== tab.id && other.project === tab.project && tabThreads[other.id] && this.loopStore.getThreadById(tabThreads[other.id]!)?.pluginKey === oldRow.pluginKey)
          tabThreads[tab.id] = (shownElsewhere && tabThreads[shownElsewhere.id]) ?? oldRow.id
        }
      } else {
        if (threadId) tabThreads[tab.id] = threadId
        this.queue.restoreFromClosed(tab.id)
      }
      if (layout) layouts[tab.id] = layout
    }

    const allClosed = [...saved.closed.filter((found) => !back.includes(found)), ...closing]
    const evicted = allClosed.length > CLOSED_TABS ? allClosed.slice(0, allClosed.length - CLOSED_TABS) : []
    for (const entry of evicted) this.queue.deleteClosed(entry.tab.id)
    const closed = allClosed.slice(-CLOSED_TABS)

    this.store.update({ tabs, active, tabThreads, layouts, closed })

    for (const tab of tabs) {
      const old = before.get(tab.id)
      if (old && old.agent !== tab.agent) this.sessions.leaveAgent(tab.id, old)
      else if (old && !sameRunSettings(old, tab)) this.sessions.configure(tab)
    }
    for (const { tab } of closing) {
      for (const state of this.clients.values()) {
        state.hydrated.delete(tab.id)
        state.pending.delete(tab.id)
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
        if (state.pending.has(active)) void this.hydrateOne(clientReply, state, active)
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
