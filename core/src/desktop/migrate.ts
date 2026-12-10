import { DEFAULT_AGENT, type AgentId, type ChangedFile, type ContextReading, type ImageAttachment, type PaneWidths, type PluginLayout, type TabInfo } from "@comet/protocol"
import { readFileSync } from "node:fs"
import type { BlobRef } from "../engine/blobs"
import type { LoopStore, StoredHandoff, StoredQueueMessage, StoredRewind } from "../engine/store"
import { writeJsonFile } from "../platform/data-files"
import { paneWidths, refAgent, refSession, type Handoff, type TabThread, type WaitingMessage } from "./state"

/** A closed tab as persisted in slim `window.json` (UI chrome + `threadId` pointer into `comet.db`). */
export interface SlimClosedTab {
  readonly tab: TabInfo
  readonly index: number
  readonly threadId?: string
  readonly layout?: PluginLayout
}

/** Slim per-instance window chrome persisted in `window.json` (zero thread state). */
export interface SlimWindowState {
  readonly tabs: readonly TabInfo[]
  readonly active?: string
  /** Open `tabId` -> immutable Comet `threadId` in `comet.db`. Absent for blank unstarted tabs. */
  readonly tabThreads: Readonly<Record<string, string>>
  /** Most recent first. */
  readonly recent: readonly string[]
  /** Each tab's plugin layout. */
  readonly layouts: Readonly<Record<string, PluginLayout>>
  /** Tabs closed lately, newest last, for ⌘⇧T. */
  readonly closed: readonly SlimClosedTab[]
  /** Pane widths dragged by the user. */
  readonly widths: PaneWidths
}

/** Per-instance prefix so `dev` (`COMET_INSTANCE=native`) and installed Comet tab queues never collide in shared `comet.db`. */
export const instanceQueuePrefix = () => (process.env.COMET_INSTANCE ? `${process.env.COMET_INSTANCE}:` : "")

export const tabQueueOwner = (tabId: string) => `tab:${instanceQueuePrefix()}${tabId}`
export const closedQueueOwner = (tabId: string) => `closed:${instanceQueuePrefix()}${tabId}`
export const keyedQueueOwner = (project: string, key: string) => `key:${project}\n${key}`

export const emptySlimWindowState = (): SlimWindowState => ({
  tabs: [],
  tabThreads: {},
  recent: [],
  layouts: {},
  closed: [],
  widths: {},
})

interface LegacyClosedTab {
  readonly tab?: unknown
  readonly index?: unknown
  readonly thread?: LegacyTabThread
  readonly threadId?: unknown
  readonly layout?: PluginLayout
}

interface SerializedLegacyMessage extends Omit<WaitingMessage, "images"> {
  readonly images?: readonly ImageAttachment[]
  readonly blobs?: readonly BlobRef[]
}

type LegacyTabThread = TabThread & {
  readonly baseline?: unknown
  readonly turnBaseline?: unknown
  readonly turnHead?: unknown
  readonly turnStart?: unknown
}

interface RawWindowFile {
  readonly tabs?: unknown
  readonly active?: unknown
  readonly tabThreads?: unknown
  readonly recent?: unknown
  readonly layouts?: unknown
  readonly closed?: unknown
  readonly widths?: unknown
  readonly threads?: unknown
  readonly keyed?: unknown
  readonly keys?: unknown
  readonly moved?: unknown
  readonly forks?: unknown
  readonly handoffs?: unknown
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

const withAgent = (tab: TabInfo): TabInfo => (tab.agent ? tab : { ...tab, agent: DEFAULT_AGENT })

function isTab(value: unknown): value is TabInfo {
  const tab = value as Partial<TabInfo> | null
  return (
    typeof tab?.id === "string" &&
    typeof tab.title === "string" &&
    typeof tab.project === "string" &&
    Array.isArray(tab.terminals) &&
    typeof tab.model === "string" &&
    typeof tab.permissionMode === "string"
  )
}

function upgradeLegacyThread(raw: LegacyTabThread): TabThread {
  const { baseline: _b, turnBaseline: _tb, turnHead: _th, turnStart: _ts, threadStart, ...rest } = raw
  return { ...rest, ...(typeof threadStart === "string" ? { threadStart } : {}) }
}

function hydrateLegacyQueue(rawQueue: readonly WaitingMessage[] | undefined, loopStore: LoopStore): StoredQueueMessage[] {
  if (!Array.isArray(rawQueue) || !rawQueue.length) return []
  const out: StoredQueueMessage[] = []
  for (const entry of rawQueue) {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.text !== "string") continue
    const msg = entry as unknown as SerializedLegacyMessage
    let images: readonly ImageAttachment[] | undefined
    if (Array.isArray(msg.blobs) && msg.blobs.length) {
      const hydrated = loopStore.blobs.hydrate(msg.blobs)
      if (hydrated.length) images = hydrated
    } else if (Array.isArray(msg.images) && msg.images.length) {
      images = msg.images
    }
    out.push({
      id: msg.id,
      text: msg.text,
      ...(images?.length ? { images } : {}),
      ...(msg.newWorktree ? { newWorktree: true } : {}),
    })
  }
  return out
}

function hasThreadState(thread: TabThread, queue: readonly StoredQueueMessage[]): boolean {
  return Boolean(
    thread.sessionId ||
      thread.agent ||
      thread.threadStart ||
      thread.turnFrom ||
      thread.turnTo ||
      (thread.turnChanges && Object.keys(thread.turnChanges).length > 0) ||
      thread.context ||
      thread.branch ||
      thread.key ||
      queue.length > 0 ||
      thread.rewind ||
      thread.movedAt ||
      thread.handoff,
  )
}

function parseLegacyKeys(raw: unknown): Record<string, TabThread> {
  if (!isRecord(raw)) return {}
  const out: Record<string, TabThread> = {}
  for (const [id, sessionId] of Object.entries(raw)) {
    const sep = id.indexOf("\n")
    if (sep <= 0 || typeof sessionId !== "string" || !sessionId) continue
    out[id] = { key: id.slice(sep + 1), sessionId, agent: DEFAULT_AGENT }
  }
  return out
}

function parseRef(ref: string): { readonly agent: AgentId; readonly sessionId: string } | undefined {
  const sep = ref.indexOf("\n")
  if (sep <= 0) return undefined
  const agent = refAgent(ref)
  const sessionId = refSession(ref)
  if (!agent || !sessionId) return undefined
  return { agent, sessionId }
}

/**
 * Loads `window.json` into slim `SlimWindowState`. If legacy dual-storage thread fields
 * (`threads`, `keyed`, `keys`, `moved`, `forks`, `handoffs`, or `closed[].thread`) are present,
 * atomically migrates them into `loopStore` (`comet.db`) and rewrites `window.json` in slim format.
 * Holds any queues that survived a quit so messages never auto-send unexpectedly on launch.
 */
export function loadAndMigrateWindowState(
  path: string,
  loopStore: LoopStore,
): { readonly state: SlimWindowState; readonly migrated: boolean } {
  let raw: RawWindowFile
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (!isRecord(parsed)) return { state: emptySlimWindowState(), migrated: false }
    raw = parsed as RawWindowFile
  } catch {
    return { state: emptySlimWindowState(), migrated: false }
  }

  const tabs = Array.isArray(raw.tabs) ? raw.tabs.filter(isTab).map(withAgent) : []
  const active = typeof raw.active === "string" ? raw.active : undefined
  const recent = Array.isArray(raw.recent) ? raw.recent.filter((dir): dir is string => typeof dir === "string") : []
  const layouts = isRecord(raw.layouts) ? (raw.layouts as Record<string, PluginLayout>) : {}
  const widths = paneWidths(raw.widths)
  const rawClosed = Array.isArray(raw.closed) ? (raw.closed as LegacyClosedTab[]) : []
  const existingTabThreads: Record<string, string> = {}
  if (isRecord(raw.tabThreads)) {
    for (const [tabId, threadId] of Object.entries(raw.tabThreads)) {
      if (typeof threadId === "string" && threadId) existingTabThreads[tabId] = threadId
    }
  }

  const hasLegacy =
    "threads" in raw ||
    "keyed" in raw ||
    "keys" in raw ||
    "moved" in raw ||
    "forks" in raw ||
    "handoffs" in raw ||
    rawClosed.some((entry) => isRecord(entry) && "thread" in entry)

  if (!hasLegacy) {
    const closed: SlimClosedTab[] = rawClosed
      .filter((entry): entry is LegacyClosedTab & { readonly tab: TabInfo; readonly index: number } => isTab(entry?.tab) && Number.isInteger(entry.index))
      .map((entry) => ({
        tab: withAgent(entry.tab),
        index: entry.index,
        ...(typeof entry.threadId === "string" && entry.threadId ? { threadId: entry.threadId } : {}),
        ...(entry.layout ? { layout: entry.layout } : {}),
      }))
    const state: SlimWindowState = {
      tabs,
      ...(active !== undefined ? { active } : {}),
      tabThreads: existingTabThreads,
      recent,
      layouts,
      closed,
      widths,
    }
    const queueOwners = [
      ...tabs.map((tab) => tabQueueOwner(tab.id)),
      ...closed.map((entry) => closedQueueOwner(entry.tab.id)),
      ...loopStore.listKeyedThreads().map(({ project, pluginKey }) => keyedQueueOwner(project, pluginKey)),
    ]
    loopStore.holdQueues(queueOwners)
    return { state, migrated: false }
  }

  const tabThreads: Record<string, string> = { ...existingTabThreads }
  const closed: SlimClosedTab[] = []

  const ensureRefThread = (ref: string, fallbackProject = ""): string | undefined => {
    const parsed = parseRef(ref)
    if (!parsed) return loopStore.getThreadById(ref)?.id
    return loopStore.ensureByNative(parsed.agent, parsed.sessionId, fallbackProject)
  }

  const resolveHandoff = (handoff: Handoff | undefined, fallbackProject: string): StoredHandoff | undefined => {
    if (!handoff || typeof handoff.from !== "string" || !handoff.from) return undefined
    const fromId = ensureRefThread(handoff.from, fallbackProject)
    return {
      from: fromId ?? handoff.from,
      ...(handoff.fromModel ? { fromModel: handoff.fromModel } : {}),
      ...(handoff.toModel ? { toModel: handoff.toModel } : {}),
      ...(handoff.rewind ? { rewind: handoff.rewind } : {}),
    }
  }

  const migrateThread = (
    rawThread: unknown,
    fallbackProject: string,
    fallbackAgent: AgentId | undefined,
    queueOwnerId: string,
    existingId?: string,
  ): string | undefined => {
    if (!isRecord(rawThread)) return existingId
    const thread = upgradeLegacyThread(rawThread as unknown as LegacyTabThread)
    const queue = hydrateLegacyQueue(thread.queue, loopStore)
    if (!hasThreadState(thread, queue)) return existingId

    const effectiveDriver = thread.agent ?? (thread.sessionId ? fallbackAgent : undefined)
    let id: string
    if (thread.sessionId && effectiveDriver) {
      id = loopStore.ensureByNative(effectiveDriver, thread.sessionId, fallbackProject)
    } else if (existingId && loopStore.getThreadById(existingId)) {
      id = existingId
    } else {
      id = loopStore.createThread({
        project: fallbackProject,
        ...(thread.agent ? { driver: thread.agent } : {}),
        ...(thread.sessionId ? { nativeSessionId: thread.sessionId } : {}),
        ...(thread.key ? { pluginKey: thread.key } : {}),
      })
    }

    const existing = loopStore.getThreadById(id)
    const handoff = resolveHandoff(thread.handoff, fallbackProject)
    const rewind: StoredRewind | undefined =
      thread.rewind && typeof thread.rewind.at === "string" && typeof thread.rewind.from === "string" ? thread.rewind : undefined
    const context: ContextReading | undefined = thread.context

    loopStore.updateThreadById(id, {
      ...(!existing?.project && fallbackProject ? { project: fallbackProject } : {}),
      ...(!existing?.originProject && fallbackProject ? { originProject: fallbackProject } : {}),
      ...(effectiveDriver ? { driver: effectiveDriver } : {}),
      ...(thread.branch ? { branch: thread.branch } : {}),
      ...(thread.key ? { pluginKey: thread.key } : {}),
      ...(handoff ? { handoff } : {}),
      ...(rewind ? { rewind } : {}),
      ...(thread.movedAt ? { movedAtMsgId: thread.movedAt } : {}),
      ...(thread.threadStart ? { threadStart: thread.threadStart } : {}),
      ...(thread.turnFrom ? { turnFrom: thread.turnFrom } : {}),
      ...(thread.turnTo ? { turnTo: thread.turnTo } : {}),
      ...(context ? { context } : {}),
    })

    if (isRecord(thread.turnChanges)) {
      const turnEnded = isRecord(thread.turnEnded) ? (thread.turnEnded as Record<string, number>) : {}
      for (const [messageId, files] of Object.entries(thread.turnChanges)) {
        if (!Array.isArray(files) || !files.length) continue
        const endedAt = typeof turnEnded[messageId] === "number" ? turnEnded[messageId]! : 0
        loopStore.saveTurnChangesById(id, existing?.project || fallbackProject, messageId, files as readonly ChangedFile[], endedAt)
      }
    }

    if (queue.length) {
      loopStore.setQueue(queueOwnerId, queue, true)
    }
    return id
  }

  loopStore.db.transaction(() => {
    // 1. Moved worktree threads (`agent\nsessionId -> movedDir`).
    if (isRecord(raw.moved)) {
      for (const [ref, dir] of Object.entries(raw.moved)) {
        if (typeof dir !== "string" || !dir) continue
        const id = ensureRefThread(ref, dir)
        if (id) loopStore.updateThreadById(id, { project: dir })
      }
    }

    // 2. Fork lineage (`childRef -> parentRef`).
    if (isRecord(raw.forks)) {
      for (const [childRef, parentRef] of Object.entries(raw.forks)) {
        if (typeof parentRef !== "string" || !parentRef) continue
        const parentId = ensureRefThread(parentRef)
        const childId = ensureRefThread(childRef)
        if (childId && parentId) loopStore.updateThreadById(childId, { forkedFrom: parentId })
      }
    }

    // 3. Completed handoffs (`targetRef -> Handoff`).
    if (isRecord(raw.handoffs)) {
      for (const [targetRef, rawHandoff] of Object.entries(raw.handoffs)) {
        if (!isRecord(rawHandoff) || typeof rawHandoff.from !== "string") continue
        const targetId = ensureRefThread(targetRef)
        const resolved = resolveHandoff(rawHandoff as unknown as Handoff, "")
        if (targetId && resolved) loopStore.updateThreadById(targetId, { handoff: resolved })
      }
    }

    // 4. Open tabs' threads (`threads[tabId]`).
    const rawThreads = isRecord(raw.threads) ? raw.threads : {}
    for (const tab of tabs) {
      const migratedId = migrateThread(rawThreads[tab.id], tab.project, tab.agent, tabQueueOwner(tab.id), tabThreads[tab.id])
      if (migratedId) tabThreads[tab.id] = migratedId
    }

    // 5. Parked plugin keyed threads (`keyed` or ancient `keys`).
    const rawKeyed = isRecord(raw.keyed) ? raw.keyed : parseLegacyKeys(raw.keys)
    for (const [id, rawThread] of Object.entries(rawKeyed)) {
      const sep = id.indexOf("\n")
      if (sep <= 0 || !isRecord(rawThread)) continue
      const project = id.slice(0, sep)
      const key = typeof rawThread.key === "string" && rawThread.key ? rawThread.key : id.slice(sep + 1)
      const migratedId = migrateThread({ ...rawThread, key }, project, undefined, keyedQueueOwner(project, key))
      if (migratedId) loopStore.setKeyedThread(project, key, migratedId)
    }

    // 6. Closed tabs (`closed[].thread`).
    for (const entry of rawClosed) {
      if (!isTab(entry?.tab) || !Number.isInteger(entry.index)) continue
      const closedTab = withAgent(entry.tab)
      const existingClosedId = typeof entry.threadId === "string" && entry.threadId ? entry.threadId : undefined
      const migratedId = entry.thread
        ? migrateThread(entry.thread, closedTab.project, closedTab.agent, closedQueueOwner(closedTab.id), existingClosedId)
        : existingClosedId
      closed.push({
        tab: closedTab,
        index: entry.index as number,
        ...(migratedId ? { threadId: migratedId } : {}),
        ...(entry.layout ? { layout: entry.layout } : {}),
      })
    }
  })()

  const state: SlimWindowState = {
    tabs,
    ...(active !== undefined ? { active } : {}),
    tabThreads,
    recent,
    layouts,
    closed,
    widths,
  }
  writeJsonFile(path, state)
  return { state, migrated: true }
}
