import type { AgentId, CoreMessage, HandoffEnd, ThreadItem } from "@comet/protocol"
import type { Agents } from "../engine/registry"
import type { LoopStore, MirroredThreadMeta } from "../engine/store"
import { errorMessage } from "../platform/errors"
import type { Send } from "../platform/handlers"
import { unwrapUserItem } from "../engine/prompt-wrappers"
import { refAgent, refSession, type Handoff } from "./state"
import { publicSessionId, rowToTabThread, type Store } from "./store"
import type { Turns } from "./turns"

export class Transcripts {
  constructor(
    private readonly store: Store,
    private readonly agents: Pick<Agents, "get">,
    private readonly turns: Turns,
    private readonly broadcast: Send,
    private readonly loopStore: LoopStore,
  ) {}

  async readThread(threadId: string, agentId: AgentId, project: string, nativeSessionId?: string): Promise<ThreadItem[]> {
    const mirrored = this.loopStore.getItemsById(threadId)
    if (mirrored.length) return mirrored
    if (!nativeSessionId) return []
    const items = await this.agents.get(agentId).threads.history(project, nativeSessionId)
    if (items.length) this.loopStore.importItemsById(threadId, items)
    return items
  }

  async readSession(agentId: AgentId, project: string, sessionId: string): Promise<ThreadItem[]> {
    const row = this.loopStore.resolveThread(agentId, sessionId)
    if (row) return this.readThread(row.id, agentId, project, row.nativeSessionId)
    const items = await this.agents.get(agentId).threads.history(project, sessionId)
    if (items.length) {
      const id = this.loopStore.ensureByNative(agentId, sessionId, project)
      this.loopStore.importItemsById(id, items)
    }
    return items
  }

  resolveHandoffSource(from: string): MirroredThreadMeta | undefined {
    const byId = this.loopStore.getThreadById(from)
    if (byId) return byId
    if (from.includes("\n")) return this.loopStore.findByNative(refAgent(from), refSession(from))
    return undefined
  }

  handoffSourceAgent(handoff: Handoff): AgentId {
    const source = this.resolveHandoffSource(handoff.from)
    return source?.driver ?? refAgent(handoff.from)
  }

  async show(tabId: string, send: Send) {
    const { sessionId, handoff } = this.store.thread(tabId)
    if (!sessionId && !handoff) return
    const still = this.store.watch(tabId)
    const items = await this.read(tabId)
    if (!still()) return
    send(this.message(tabId, items))
    this.fillContext(tabId)
  }

  async read(tabId: string): Promise<ThreadItem[]> {
    const tab = this.store.tab(tabId)
    const row = this.store.threadRow(tabId)
    const { sessionId, rewind, handoff, agent = tab.agent } = rowToTabThread(row)
    if (!sessionId && !handoff) return []
    try {
      const rawOwn =
        sessionId && row
          ? kept(await this.readThread(row.id, agent, tab.project, row.nativeSessionId), rewind)
          : []
      const own = sessionId ? this.turns.withSummaries(row?.id, rawOwn) : []
      return handoff
        ? [...(await this.before(tab.project, handoff)), this.handoffItem(handoff, end(agent, sessionId ? handoff.toModel : tab.model)), ...own]
        : own
    } catch (error) {
      this.broadcast({ type: "error", message: `Comet could not read the thread in “${tab.title}”`, detail: errorMessage(error) })
      return []
    }
  }

  async handedOver(tabId: string): Promise<ThreadItem[]> {
    const handoff = this.store.handoffOf(tabId)
    return handoff ? this.before(this.store.projectOf(tabId), handoff) : []
  }

  private async before(project: string, handoff: Handoff): Promise<ThreadItem[]> {
    const source = this.resolveHandoffSource(handoff.from)
    const agent = source?.driver ?? refAgent(handoff.from)
    const raw = source
      ? kept(await this.readThread(source.id, agent, source.project || project, source.nativeSessionId), handoff.rewind)
      : kept(await this.readSession(agent, project, refSession(handoff.from)), handoff.rewind)
    const items = this.turns.withSummaries(source?.id, raw)
    const earlier = source?.handoff
    return earlier
      ? [...(await this.before(source?.project || project, earlier)), this.handoffItem(earlier, end(agent, earlier.toModel)), ...items]
      : items
  }

  message(tabId: string, items: readonly ThreadItem[]): CoreMessage {
    const row = this.store.threadRow(tabId)
    const context = row?.context
    const forkedFrom = row?.forkedFrom ? this.resolvePublicId(row.forkedFrom) : undefined
    return { type: "session.history", tabId, items, ...(context ? { context } : {}), ...(forkedFrom ? { forkedFrom } : {}) }
  }

  fillContext(tabId: string) {
    const tab = this.store.findTab(tabId)
    const row = this.store.threadRow(tabId)
    const still = this.store.watch(tabId)
    if (!tab || !row?.nativeSessionId || row.context || row.rewind) return
    const nativeSessionId = row.nativeSessionId
    const read = async () => this.agents.get(this.store.agentOf(tabId)).threads.context(tab.project, nativeSessionId)
    void read()
      .catch(() => undefined)
      .then((context) => {
        if (!context || !still() || this.store.thread(tabId).context) return
        this.store.updateThread(tabId, { context })
        this.broadcast({ type: "session.event", tabId, event: { kind: "context", reading: context } })
      })
  }

  private resolvePublicId(ref: string): string {
    if (ref.includes("\n")) return refSession(ref)
    const parent = this.loopStore.getThreadById(ref)
    return parent ? (publicSessionId(parent) ?? parent.id) : ref
  }

  private handoffItem(handoff: Handoff, to: HandoffEnd): ThreadItem {
    const source = this.resolveHandoffSource(handoff.from)
    const fromAgent = source?.driver ?? refAgent(handoff.from)
    const fromPublicId = source ? (publicSessionId(source) ?? source.id) : refSession(handoff.from)
    return {
      type: "handoff",
      id: `handoff:${fromAgent}:${fromPublicId}`,
      from: end(fromAgent, handoff.fromModel),
      to,
    }
  }
}

function kept(items: readonly ThreadItem[], rewind: Handoff["rewind"]): ThreadItem[] {
  const cut = rewind ? items.findIndex((item) => item.id === rewind.from) : -1
  return (cut < 0 ? items : items.slice(0, cut)).map(unwrapUserItem)
}

const end = (agent: AgentId, model: string | undefined): HandoffEnd => ({ agent, ...(model ? { model } : {}) })
