import { DEFAULT_AGENT, type AgentId, type ChangedFile, type ImageAttachment, type PluginLayout } from "@comet/protocol"
import type { BlobRef } from "../engine/blobs"
import type { LoopStore, StoredHandoff, StoredQueueMessage, StoredRewind, UpdateThreadPatch } from "../engine/store"
import { readJsonFile } from "../platform/data-files"
import { emptyWindowState, isRecord, isTab, parseWindowState, readTab, refAgent, refSession, saveWindowState, type ClosedTab, type TabThread, type WindowState } from "./state"

// A queue had these owners before it belonged to its thread. Dev Comet (`COMET_INSTANCE=native`) and installed Comet share `comet.db`.
const instancePrefix = () => (process.env.COMET_INSTANCE ? `${process.env.COMET_INSTANCE}:` : "")
export const tabQueueOwner = (tabId: string) => `tab:${instancePrefix()}${tabId}`
export const closedQueueOwner = (tabId: string) => `closed:${instancePrefix()}${tabId}`
export const keyedQueueOwner = (project: string, key: string) => `key:${project}\n${key}`

const LEGACY_KEYS = ["threads", "keyed", "keys", "moved", "forks", "handoffs"] as const
const THREAD_STATE_KEYS = ["sessionId", "agent", "threadStart", "turnFrom", "turnTo", "context", "branch", "key", "rewind", "movedAt", "handoff"] as const
const DIRECT_COPY = ["branch", "movedAt", "threadStart", "turnFrom", "turnTo", "context"] as const
type LegacyThread = Omit<TabThread, "pluginKey"> & { readonly key?: string; readonly queue?: readonly unknown[]; readonly turnChanges?: Readonly<Record<string, readonly ChangedFile[]>>; readonly turnEnded?: Readonly<Record<string, number>> }

function hydrateQueue(raw: unknown, loopStore: LoopStore): StoredQueueMessage[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((e): StoredQueueMessage[] => {
    if (!isRecord(e) || typeof e.id !== "string" || typeof e.text !== "string") return []
    const blobs = Array.isArray(e.blobs) && e.blobs.length ? loopStore.blobs.hydrate(e.blobs as BlobRef[]) : []
    const images = blobs.length ? blobs : Array.isArray(e.images) && e.images.length ? (e.images as ImageAttachment[]) : undefined
    return [{ id: e.id, text: e.text, ...(images ? { images } : {}), ...(e.newWorktree ? { newWorktree: true } : {}) }]
  })
}

/** Gives each queue that a tab, a closed tab or a plugin's key still owns to its thread. */
function moveQueuesToThreads(path: string, state: WindowState, loopStore: LoopStore): WindowState {
  return loopStore.db.transaction(() => {
    const tabThreads = { ...state.tabThreads }
    let made = false
    const move = (owner: string, project: string, threadId: string | undefined): string | undefined => {
      if (!loopStore.getQueue(owner).messages.length) return threadId
      const known = threadId && loopStore.getThreadById(threadId)?.id, id = known || loopStore.createThread({ project, updatedAt: 0 })
      made ||= !known
      loopStore.moveQueue(owner, id)
      return id
    }
    for (const { id, project } of state.tabs) { const threadId = move(tabQueueOwner(id), project, tabThreads[id]); if (threadId) tabThreads[id] = threadId }
    const closed = state.closed.map((entry) => { const threadId = move(closedQueueOwner(entry.tab.id), entry.tab.project, entry.threadId); return threadId ? { ...entry, threadId } : entry })
    for (const { project, pluginKey, thread } of loopStore.listKeyedThreads()) move(keyedQueueOwner(project, pluginKey), project, thread.id)
    if (!made) return state
    const next = { ...state, tabThreads, closed }
    // Written before the queues commit, so no queue moves to a thread that no tab names.
    saveWindowState(path, next)
    return next
  })()
}

// Holds queues that survived a quit, so their messages never send by themselves at launch.
export function loadAndMigrateWindowState(path: string, loopStore: LoopStore): { readonly state: WindowState; readonly migrated: boolean } {
  const raw = readJsonFile(path)
  if (!isRecord(raw)) return { state: emptyWindowState(), migrated: false }
  const base = parseWindowState(raw), rawClosed = Array.isArray(raw.closed) ? raw.closed : []
  if (!LEGACY_KEYS.some((k) => k in raw) && !rawClosed.some((e) => isRecord(e) && "thread" in e)) {
    const state = moveQueuesToThreads(path, base, loopStore)
    loopStore.holdQueues([...Object.values(state.tabThreads), ...state.closed.flatMap((e) => e.threadId ?? []), ...loopStore.listKeyedThreads().map(({ thread }) => thread.id)])
    return { state, migrated: false }
  }

  const tabThreads: Record<string, string> = { ...base.tabThreads }, closed: ClosedTab[] = []
  const ensureRef = (ref: string, project = ""): string | undefined => {
    if (ref.indexOf("\n") <= 0) return loopStore.getThreadById(ref)?.id
    const agent = refAgent(ref), sessionId = refSession(ref)
    return agent && sessionId ? loopStore.ensureByNative(agent, sessionId, project, { updatedAt: 0 }) : undefined
  }
  const resolveHandoff = (h: unknown, project: string): StoredHandoff | undefined => {
    if (!isRecord(h) || typeof h.from !== "string" || !h.from) return undefined
    const src = h as unknown as StoredHandoff
    return { from: ensureRef(src.from, project) ?? src.from, ...(src.fromModel ? { fromModel: src.fromModel } : {}), ...(src.toModel ? { toModel: src.toModel } : {}), ...(src.rewind ? { rewind: src.rewind } : {}) }
  }
  const migrateThread = (rawThread: unknown, project: string, fallbackAgent: AgentId | undefined, existingId?: string): string | undefined => {
    if (!isRecord(rawThread)) return existingId
    const thread: LegacyThread = { ...(rawThread as LegacyThread), threadStart: typeof rawThread.threadStart === "string" ? rawThread.threadStart : undefined }
    const queue = hydrateQueue(thread.queue, loopStore)
    if (!queue.length && !(isRecord(thread.turnChanges) && Object.keys(thread.turnChanges).length) && !THREAD_STATE_KEYS.some((k) => thread[k])) return existingId

    const agent = thread.agent ?? (thread.sessionId ? fallbackAgent : undefined)
    const id = thread.sessionId && agent
      ? loopStore.ensureByNative(agent, thread.sessionId, project, { updatedAt: 0 })
      : existingId && loopStore.getThreadById(existingId) ? existingId
      : loopStore.createThread({ project, updatedAt: 0, ...(thread.agent ? { agent: thread.agent } : {}), ...(thread.sessionId ? { nativeSessionId: thread.sessionId } : {}), ...(thread.key ? { pluginKey: thread.key } : {}) })

    const existing = loopStore.getThreadById(id), handoff = resolveHandoff(thread.handoff, project)
    const rewind = isRecord(thread.rewind) && typeof thread.rewind.at === "string" && typeof thread.rewind.from === "string" ? (thread.rewind as StoredRewind) : undefined
    const patch: Record<string, unknown> = {
      updatedAt: existing?.updatedAt ?? 0, ...(!existing?.project && project ? { project } : {}), ...(!existing?.originProject && project ? { originProject: project } : {}),
      ...(agent ? { agent } : {}), ...(thread.key ? { pluginKey: thread.key } : {}), ...(handoff ? { handoff } : {}), ...(rewind ? { rewind } : {}),
    }
    for (const k of DIRECT_COPY) if (thread[k]) patch[k] = thread[k]
    loopStore.updateThreadById(id, patch as UpdateThreadPatch)
    if (isRecord(thread.turnChanges)) {
      const ended = isRecord(thread.turnEnded) ? thread.turnEnded : {}
      for (const [msgId, files] of Object.entries(thread.turnChanges)) {
        if (Array.isArray(files) && files.length) loopStore.saveTurnChangesById(id, existing?.project || project, msgId, files, typeof ended[msgId] === "number" ? (ended[msgId] as number) : 0)
      }
    }
    // Two tabs may have run one session. A run cut off by a crash left its messages here.
    if (queue.length) loopStore.setQueue(id, [...loopStore.getQueue(id).messages.filter((m) => !queue.some((q) => q.id === m.id)), ...queue], true)
    return id
  }

  loopStore.db.transaction(() => {
    const patchRef = (ref: string, patch: UpdateThreadPatch, project = "") => {
      const id = ensureRef(ref, project)
      if (id) loopStore.updateThreadById(id, { ...patch, updatedAt: loopStore.getThreadById(id)?.updatedAt ?? 0 })
    }
    if (isRecord(raw.moved)) for (const [ref, dir] of Object.entries(raw.moved)) if (typeof dir === "string" && dir) patchRef(ref, { project: dir }, dir)
    if (isRecord(raw.forks)) for (const [child, parent] of Object.entries(raw.forks)) { const pid = typeof parent === "string" && parent ? ensureRef(parent) : undefined; if (pid) patchRef(child, { forkedFrom: pid }) }
    if (isRecord(raw.handoffs)) for (const [ref, h] of Object.entries(raw.handoffs)) { const r = resolveHandoff(h, ""); if (r) patchRef(ref, { handoff: r }) }

    const rawThreads = isRecord(raw.threads) ? raw.threads : {}
    for (const tab of base.tabs) { const id = migrateThread(rawThreads[tab.id], tab.project, tab.agent, tabThreads[tab.id]); if (id) tabThreads[tab.id] = id }

    const rawKeyed: Record<string, unknown> = isRecord(raw.keyed) ? raw.keyed
      : isRecord(raw.keys) ? Object.fromEntries(Object.entries(raw.keys).flatMap(([id, sid]) => (id.indexOf("\n") > 0 && typeof sid === "string" && sid ? [[id, { key: id.slice(id.indexOf("\n") + 1), sessionId: sid, agent: DEFAULT_AGENT }]] : []))) : {}
    for (const [keyId, rawThread] of Object.entries(rawKeyed)) {
      const sep = keyId.indexOf("\n")
      if (sep <= 0 || !isRecord(rawThread)) continue
      const project = keyId.slice(0, sep), key = typeof rawThread.key === "string" && rawThread.key ? rawThread.key : keyId.slice(sep + 1)
      const id = migrateThread({ ...rawThread, key }, project, undefined)
      if (id) loopStore.setKeyedThread(project, key, id)
    }

    for (const entry of rawClosed) {
      if (!isRecord(entry) || !isTab(entry.tab) || !Number.isInteger(entry.index)) continue
      const tab = readTab(entry.tab), prevId = typeof entry.threadId === "string" && entry.threadId ? entry.threadId : undefined
      const threadId = entry.thread ? migrateThread(entry.thread, tab.project, tab.agent, prevId) : prevId
      closed.push({ tab, index: entry.index as number, ...(threadId ? { threadId } : {}), ...(entry.layout ? { layout: entry.layout as PluginLayout } : {}) })
    }
  })()

  const state: WindowState = { ...base, tabThreads, closed }
  saveWindowState(path, state)
  return { state, migrated: true }
}
