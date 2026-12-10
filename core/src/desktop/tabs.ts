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

const CLOSED_TABS = 10

type TabMessage = "tabs.save" | "tab.reopen" | "widths.save" | "worktree.check" | "worktree.remove"

export interface TabHooks {
  readonly tabClosed: (tabId: string) => void
  readonly worktreeGoing: (root: string) => void
  readonly stale?: (project: string, part: ProjectPart) => void
}

interface ClientHydration {
  readonly hydrated: Set<string>
  readonly pending: Set<string>
  readonly inFlight: Map<string, Promise<void>>
}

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
  ) {}

  async greet(reply: Send) {
    const { widths, tabs } = this.store.saved
    reply({ type: "widths", widths })
    this.send(reply)
    for (const tab of tabs) for (const fact of this.store.threadFacts(tab.id)) reply(fact)
    const front = this.store.frontTab()
    const rest = (front ? tabs.filter((other) => other.id !== front.id) : tabs).map((tab) => tab.id)
    const state: ClientHydration = { hydrated: new Set(), pending: new Set(rest), inFlight: new Map() }
    this.clients.set(reply, state)
    if (front) await this.hydrateOne(reply, state, front.id)
  }

  async whenSettled(reply: Send): Promise<void> {
    const state = this.clients.get(reply)
    if (!state || !state.inFlight.size) return
    await Promise.all([...state.inFlight.values()])
  }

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

  private send(reply: Send) {
    const { tabs, active } = this.store.saved
    reply({ type: "recent", projects: this.store.recent() })
    reply({ type: "tabs", tabs, active })
  }

  private reopen(reply: Send) {
    const found = this.store.saved.closed.findLast(({ tab }) => isProjectFolder(tab.project))
    if (!found) return
    const { tab, index } = found
    reply({ type: "tab.reopened", tab: { ...tab, terminals: [], ...(tab.terminals.some((terminal) => terminal.id === tab.panelActive) ? { panelActive: undefined } : {}) }, index })
  }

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
      this.turns.forget(tab.id)
      this.hooks.tabClosed(tab.id)
    }
    const frontProject = this.store.frontTab()?.project
    if (frontProject && this.store.takeSpaceStale(frontProject)) this.hooks.stale?.(frontProject, "space")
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
      this.sessions.flush(active)
      for (const [clientReply, state] of this.clients) {
        if (state.pending.has(active)) void this.hydrateOne(clientReply, state, active)
      }
    }
    if (!refused.length) return
    this.send(reply)
    throw notAFolder(refused[0]!.project)
  }

  private async removeWorktree(tabId: string) {
    const { project, root } = await this.requireRemovable(tabId)
    this.sessions.close(tabId)
    this.terminals.retain(tabId)
    this.hooks.worktreeGoing(root)
    await removeWorktree(project)
  }

  private async requireRemovable(tabId: string): Promise<{ readonly project: string; readonly root: string }> {
    const project = this.store.projectOf(tabId)
    const { root } = await requireRemovable(project)
    const other = this.store.saved.tabs.find((tab) => tab.id !== tabId && isInside(root, tab.project))
    if (other) throw new Error(`Close the other tabs in this worktree first. One works in ${other.project}.`)
    return { project, root }
  }
}

const sameRunSettings = (a: RunSettings, b: RunSettings) => a.model === b.model && a.effort === b.effort && !!a.fast === !!b.fast && a.permissionMode === b.permissionMode
