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
// A page stays far below what a phone reads in one frame (24 MB), and is quick to send over a slow link.
export const PAGE_BYTES = 4_000_000
const GONE = "Comet could not find that part of the thread. Open it again."
const isBoundary = (i: ThreadItem) => i.type === "user" || i.type === "handoff"
export const itemBytes = (item: ThreadItem) => Buffer.byteLength(JSON.stringify(item))

// The first page starts at the last `turns` turns, or later if those pass the budget. It always holds the newest item
// and every live item, since live items still change and their deltas must reach a client that holds them.
export function firstPageStart(items: readonly ThreadItem[], turns: number, live: ReadonlySet<string>, budget = PAGE_BYTES): number {
  let turnStart = 0, seen = 0
  for (let i = items.length - 1; i >= 0; i--) if (isBoundary(items[i]!) && ++seen === turns) { turnStart = i; break }
  let start = items.length, bytes = 0
  while (start > turnStart && (start === items.length || bytes + itemBytes(items[start - 1]!) <= budget)) bytes += itemBytes(items[--start]!)
  const firstLive = items.findIndex((i) => live.has(i.id))
  if (firstLive >= 0) start = Math.min(start, firstLive)
  // A changes card is made from its result's turn and is not stored, so a page never starts with one.
  return items[start]?.type === "changes" ? start - 1 : start
}

export interface FirstPage { readonly turns: number; readonly live: () => ReadonlySet<string>; readonly rows?: (items: readonly ThreadItem[]) => readonly ThreadRow[] | undefined }

export class Transcripts {
  constructor(private readonly store: Store, private readonly agents: Pick<Agents, "get">, private readonly turns: Turns, private readonly broadcast: Send) {}

  async readThread(threadId: string | undefined, agentId: AgentId, project: string, nativeSessionId?: string): Promise<ThreadItem[]> {
    const ls = this.store.loopStore, mirrored = threadId ? ls.getItemsById(threadId) : []
    if (mirrored.length || !nativeSessionId) return mirrored
    const items = await this.agents.get(agentId).threads.history(project, nativeSessionId)
    if (items.length) ls.importItemsById(threadId ?? ls.ensureByNative(agentId, nativeSessionId, project), items)
    return items
  }
  resolveHandoffSource(from: string): MirroredThreadMeta | undefined {
    const ls = this.store.loopStore
    return ls.getThreadById(from) ?? (from.includes("\n") ? ls.resolveThread(refAgent(from), refSession(from)) : undefined)
  }
  handoffSourceAgent(handoff: Handoff): AgentId { return this.resolveHandoffSource(handoff.from)?.agent ?? refAgent(handoff.from) }
  async handedOver(tabId: string) { const h = this.store.threadRow(tabId)?.handoff; return h ? this.before(this.store.projectOf(tabId), h) : [] }
  message(tabId: string, items: readonly ThreadItem[]): CoreMessage {
    const row = this.store.threadRow(tabId), forkedFrom = row?.forkedFrom ? this.store.resolvePublicId(row.forkedFrom) : undefined
    return { type: "session.history", tabId, items, ...(row?.context ? { context: row.context } : {}), ...(forkedFrom ? { forkedFrom } : {}) }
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
      if (page.length && bytes + size > PAGE_BYTES) { more = true; break }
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
