import type { AgentId, CoreMessage, HandoffEnd, ThreadItem } from "@comet/protocol"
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

  async show(tabId: string, send: Send, merge?: (items: readonly ThreadItem[]) => ThreadItem[], hasLive = false) {
    const { sessionId, handoff } = this.store.thread(tabId)
    if (!sessionId && !handoff && !hasLive) return
    const still = this.store.watch(tabId)
    let items: ThreadItem[], ends: number
    // A turn that ends during the read moves its items from the live state into the store after the read took it.
    do {
      ends = this.store.turnsEnded(tabId)
      items = await this.read(tabId)
      if (!still()) return
    } while (ends !== this.store.turnsEnded(tabId))
    send(this.message(tabId, merge ? merge(items) : items)); this.fillContext(tabId)
  }

  async read(tabId: string): Promise<ThreadItem[]> {
    const tab = this.store.tab(tabId), row = this.store.threadRow(tabId)
    const { sessionId, rewind, handoff, agent = tab.agent } = rowToTabThread(row)
    if (!sessionId && !handoff) return []
    try {
      const own = sessionId && row ? this.turns.withSummaries(row.id, kept(await this.readThread(row.id, agent, tab.project, row.nativeSessionId), rewind)) : []
      return handoff ? [...(await this.before(tab.project, handoff)), this.handoffItem(handoff, end(agent, sessionId ? handoff.toModel : tab.model)), ...own] : own
    } catch (error) {
      this.broadcast({ type: "error", message: `Comet could not read the thread in “${tab.title}”`, detail: errorMessage(error) })
      return []
    }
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
