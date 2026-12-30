import type { AgentId, CoreMessage, HandoffEnd, ThreadItem, ThreadRow } from "@comet/protocol"
import type { Agents } from "../engine/registry"
import type { MirroredThreadMeta } from "../engine/store"
import { errorMessage } from "../platform/errors"
import type { Send } from "../platform/handlers"
import { unwrapUserItem } from "../engine/handoff"
import { refAgent, refSession, type Handoff } from "./state"
import { publicSessionId, rowToTabThread, type Store } from "./store"
import type { Turns } from "./turns"

const kept = (items: readonly ThreadItem[], rewind: Handoff["rewind"]) => {
  const cut = rewind ? items.findIndex((i) => i.id === rewind.from) : -1
  return (cut < 0 ? items : items.slice(0, cut)).map(unwrapUserItem)
}
const end = (agent: AgentId, model: string | undefined): HandoffEnd => ({ agent, ...(model ? { model } : {}) })
// Far below what a phone reads in one frame (24 MB).
export const FIRST_PAGE_BYTES = 4_000_000
// An older page holds up all that follows it on the connection. When the iOS app comes to the front, it drops one that does not answer a ping in 3 seconds. This takes 2 at 1 Mbit/s.
export const OLDER_PAGE_BYTES = 256_000
const GONE = "Comet could not find that part of the thread. Open it again."
const isBoundary = (i: ThreadItem) => i.type === "user" || i.type === "handoff"
// A message waits for the check, so an agent that is slow to read its history must not hold it.
const CATCH_UP_MS = 5_000
export const itemBytes = (item: ThreadItem) => Buffer.byteLength(JSON.stringify(item))

// The first page starts at the last `turns` turns, or later if those pass the budget. It always holds the newest item
// and every live item, since live items still change and their deltas must reach a client that holds them.
export function firstPageStart(items: readonly ThreadItem[], turns: number, live: ReadonlySet<string>, budget = FIRST_PAGE_BYTES): number {
  let turnStart = 0, seen = 0
  for (let i = items.length - 1; i >= 0; i--) if (isBoundary(items[i]!) && ++seen === turns) { turnStart = i; break }
  let start = items.length, bytes = 0
  while (start > turnStart && (start === items.length || bytes + itemBytes(items[start - 1]!) <= budget)) bytes += itemBytes(items[--start]!)
  const firstLive = items.findIndex((i) => live.has(i.id))
  if (firstLive >= 0) start = Math.min(start, firstLive)
  // A changes card is made from its result's turn and is not stored, so a page never starts with one.
  return items[start]?.type === "changes" ? start - 1 : start
}

// What the agent's own history holds that the mirror lacks, as whole turns. A live item and the same one read back have different ids. Only a message Comet sent
// keeps its id, and in a fork not even that. A turn the agent started by itself has another id too, so one from before the mirror's end counts as known.
function turnsOutside(mirrored: readonly ThreadItem[], native: readonly ThreadItem[], end: number | undefined, importedFrom: (messageId: string) => boolean): readonly ThreadItem[] {
  const users = new Set(mirrored.flatMap((i) => (i.type === "user" ? [i.id] : []))), known = native.findLastIndex((i) => i.type === "user" && users.has(i.id))
  if (known >= 0 && importedFrom(native[known]!.id)) {
    // It may have run on since it was read.
    const read = native.slice(known).map(unwrapUserItem), at = mirrored.findIndex((i) => i.id === read[0]!.id)
    return Bun.deepEquals(mirrored.slice(at), read) ? [] : read
  }
  if (known < 0 && end === undefined) return []
  const from = native.findIndex((i, n) => n > known && i.type === "user" && (i.at ?? Infinity) > (end ?? 0))
  return from < 0 ? [] : native.slice(from)
}

export interface FirstPage { readonly turns: number; readonly live: () => ReadonlySet<string>; readonly rows?: (items: readonly ThreadItem[]) => readonly ThreadRow[] | undefined }

// The last state known of an agent's own record of a thread. `missed` says that a check could not finish, so the mirror may lack a turn, and only a check that finishes
// clears it. Then `stamp` is the state that check found, if the agent said, and `waited` says that a message waited for it.
interface Seen { readonly stamp?: string; readonly missed?: true; readonly waited?: boolean }

export class Transcripts {
  // Both by thread id.
  private readonly seen = new Map<string, Seen>()
  private readonly noting = new Map<string, Promise<void>>()
  constructor(private readonly store: Store, private readonly agents: Pick<Agents, "get">, private readonly turns: Turns, private readonly broadcast: Send) {}

  async readThread(threadId: string | undefined, agentId: AgentId, project: string, nativeSessionId?: string): Promise<ThreadItem[]> {
    const ls = this.store.loopStore, mirrored = threadId ? ls.getItemsById(threadId) : []
    if (mirrored.length || !nativeSessionId) return mirrored
    const { threads } = this.agents.get(agentId), begun = Date.now(), change = await threads.changedAt?.(project, nativeSessionId).catch(() => undefined)
    const items = await threads.history(project, nativeSessionId)
    if (items.length) {
      const id = threadId ?? ls.ensureByNative(agentId, nativeSessionId, project)
      ls.importItemsById(id, items)
      if (change) this.keepSeen(id, change, begun)
    }
    return items
  }
  // The agent may write more within the time a stamp covers, so a stamp whose time is not over yet is not kept.
  private keepSeen(threadId: string, { stamp, at }: { readonly stamp: string; readonly at: number }, begun: number) { if (at < begun) this.seen.set(threadId, { stamp }) }

  /**
   * Adds the turns the agent's own CLI wrote to a thread since Comet last looked, and says whether there were any. The agent's history also holds the turns
   * Comet runs, so nothing is added unless `atRest` holds once it is read. The mirror is never replaced: it holds what the agent leaves out or drops.
   * If a message has waited in vain for the state the record is in, `again` says whether to try once more.
   */
  async catchUp({ id, agent, project, nativeSessionId, rewind, replayReason }: MirroredThreadMeta, atRest: () => boolean, again: () => boolean = () => true): Promise<boolean> {
    const ls = this.store.loopStore
    if (!agent || !nativeSessionId || rewind || replayReason || !ls.hasItemsById(id) || !atRest()) return false
    if (this.gaveUpOn(id) && !again()) return false
    // Else the state Comet's own last turn left would read as a new one.
    await this.noting.get(id)
    const version = ls.itemsVersion(id), end = ls.lastItemAt(id), known = this.seen.get(id)
    let stamp: string | undefined
    const missed = () => {
      // The end of Comet's own turn may have noted a newer state meanwhile.
      const now = this.seen.get(id), waited = stamp === undefined ? now?.waited : this.gaveUpOn(id, stamp)
      this.seen.set(id, now === known ? { stamp, missed: true, waited } : { ...now, missed: true })
      return false
    }
    try {
      const { threads } = this.agents.get(agent), begun = Date.now(), change = await threads.changedAt?.(project, nativeSessionId)
      if (!change) return false
      stamp = change.stamp
      if (known ? !known.missed && stamp === known.stamp : change.at <= (end ?? 0)) { this.seen.set(id, { stamp }); return false }
      if (this.gaveUpOn(id, stamp) && !again()) return false
      const native = await threads.history(project, nativeSessionId, CATCH_UP_MS), now = ls.getThreadById(id)
      if (!atRest() || ls.itemsVersion(id) !== version || now?.nativeSessionId !== nativeSessionId || now.rewind || now.replayReason) return missed()
      const added = turnsOutside(ls.getItemsById(id), native, end, (messageId) => ls.importedFrom(id, messageId))
      ls.appendItemsById(id, added, change.at)
      if (known?.missed) this.seen.set(id, { stamp, missed: true })
      this.keepSeen(id, change, begun)
      return added.length > 0
    } catch { return missed() }
  }
  // An agent that did not say its state gives no sign of a new one.
  private gaveUpOn(threadId: string, stamp?: string) { const s = this.seen.get(threadId); return !!s?.waited && (s.stamp === undefined || s.stamp === stamp) }
  /** A message has waited for the check. If that could not finish, no other waits until the agent's own CLI writes more. */
  waited(threadId: string) { const s = this.seen.get(threadId); if (s?.missed) this.seen.set(threadId, { ...s, waited: true }) }
  /** Comet's own turn changed the agent's record too, and the mirror has it already. It may lack a turn that a check missed. */
  sawOwnTurn(threadId: string): Promise<void> {
    const noted = this.noteState(threadId).finally(() => { if (this.noting.get(threadId) === noted) this.noting.delete(threadId) })
    this.noting.set(threadId, noted)
    return noted
  }
  private async noteState(threadId: string) {
    const row = this.store.loopStore.getThreadById(threadId)
    if (!row?.agent || !row.nativeSessionId) return
    const change = await this.agents.get(row.agent).threads.changedAt?.(row.project, row.nativeSessionId).catch(() => undefined)
    const known = this.seen.get(threadId)
    if (change) this.seen.set(threadId, { ...(known?.missed ? known : {}), stamp: change.stamp })
  }
  resolveHandoffSource(from: string): MirroredThreadMeta | undefined {
    const ls = this.store.loopStore
    return ls.getThreadById(from) ?? (from.includes("\n") ? ls.resolveThread(refAgent(from), refSession(from)) : undefined)
  }
  handoffSourceAgent(handoff: Handoff): AgentId { return this.resolveHandoffSource(handoff.from)?.agent ?? refAgent(handoff.from) }
  async handedOver(tabId: string) { const h = this.store.threadRow(tabId)?.handoff; return h ? this.before(this.store.projectOf(tabId), h) : [] }
  message(tabId: string, items: readonly ThreadItem[]): Extract<CoreMessage, { type: "session.history" }> {
    const row = this.store.threadRow(tabId)
    return { type: "session.history", tabId, items, ...(row?.context ? { context: row.context } : {}), ...this.store.forkSource(row) }
  }

  // A handed-over thread reads from several threads, so it goes whole.
  async show(tabId: string, send: Send, merge?: (items: readonly ThreadItem[]) => ThreadItem[], evenEmpty = false, page?: FirstPage) {
    const { sessionId, handoff } = this.store.thread(tabId)
    if (!sessionId && !handoff && !evenEmpty) return
    const still = this.store.watch(tabId), read = await this.read(tabId)
    if (!still()) return
    const items = merge ? merge(read) : read
    send(page && sessionId && !handoff ? this.firstPage(tabId, items, page) : this.message(tabId, items)); this.fillContext(tabId)
  }

  private firstPage(tabId: string, items: readonly ThreadItem[], { turns, live, rows }: FirstPage): CoreMessage {
    const start = firstPageStart(items, turns, live()), shown = this.message(tabId, items.slice(start)), seeded = rows?.(items)
    return { ...shown, ...(seeded ? { rows: seeded } : {}), ...(start > 0 ? { older: items[start]!.id } : {}) }
  }

  // Older items are from finished turns, which the store holds as they are, so a page reads them from there alone.
  older(tabId: string, before: string): CoreMessage {
    const row = this.store.threadRow(tabId), { sessionId, handoff } = rowToTabThread(row)
    const found = row && sessionId && !handoff ? this.store.loopStore.itemsBefore(row.id, before) : undefined
    if (!row || !found) throw new Error(GONE)
    const page: ThreadItem[] = []
    let bytes = 0, more = false
    for (const item of found) {
      const size = itemBytes(item)
      if (page.length && bytes + size > OLDER_PAGE_BYTES) { more = true; break }
      page.push(item); bytes += size
    }
    page.reverse()
    const items = this.turns.withSummaries(row.id, page.map(unwrapUserItem))
    return { type: "session.older", tabId, before, ...(more ? { older: page[0]!.id } : {}), items }
  }

  async read(tabId: string): Promise<ThreadItem[]> {
    try { return await this.readOrThrow(tabId) } catch (error) { this.broadcast(this.unreadable(tabId, error)); return [] }
  }
  async readOrThrow(tabId: string): Promise<ThreadItem[]> {
    const tab = this.store.tab(tabId), row = this.store.threadRow(tabId)
    const { sessionId, rewind, handoff, agent = tab.agent } = rowToTabThread(row)
    if (!sessionId && !handoff) return []
    const own = sessionId && row ? this.turns.withSummaries(row.id, kept(await this.readThread(row.id, agent, tab.project, row.nativeSessionId), rewind)) : []
    return handoff ? [...(await this.before(tab.project, handoff)), this.handoffItem(handoff, end(agent, sessionId ? handoff.toModel : tab.model)), ...own] : own
  }
  unreadable(tabId: string, error: unknown): CoreMessage {
    return { type: "error", message: `Comet could not read the thread in “${this.store.findTab(tabId)?.title ?? "a closed tab"}”`, detail: errorMessage(error) }
  }

  private async before(project: string, handoff: Handoff): Promise<ThreadItem[]> {
    const source = this.resolveHandoffSource(handoff.from), agent = source?.agent ?? refAgent(handoff.from)
    const raw = await this.readThread(source?.id, agent, source?.project || project, source ? source.nativeSessionId : refSession(handoff.from))
    const items = this.turns.withSummaries(source?.id, kept(raw, handoff.rewind)), earlier = source?.handoff
    return earlier ? [...(await this.before(source?.project || project, earlier)), this.handoffItem(earlier, end(agent, earlier.toModel)), ...items] : items
  }

  fillContext(tabId: string) {
    const tab = this.store.findTab(tabId), row = this.store.threadRow(tabId), still = this.store.watch(tabId)
    if (!tab || !row?.nativeSessionId || row.context || row.rewind) return
    const nativeId = row.nativeSessionId
    void Promise.resolve().then(() => this.agents.get(this.store.agentOf(tabId)).threads.context(tab.project, nativeId)).catch(() => undefined).then((context) => {
      if (!context || !still() || this.store.threadRow(tabId)?.context) return
      this.store.updateThread(tabId, { context })
      this.broadcast({ type: "session.event", tabId, event: { kind: "context", reading: context } })
    })
  }

  private handoffItem(handoff: Handoff, to: HandoffEnd): ThreadItem {
    const source = this.resolveHandoffSource(handoff.from), fromAgent = source?.agent ?? refAgent(handoff.from)
    return { type: "handoff", id: `handoff:${fromAgent}:${source ? (publicSessionId(source) ?? source.id) : refSession(handoff.from)}`, from: end(fromAgent, handoff.fromModel), to }
  }
}
