import type { AgentId, CoreMessage, HandoffEnd, ThreadItem } from "@comet/protocol"
import type { Agents } from "../engine/registry"
import { withoutSkill } from "../engine/skills/expand"
import type { LoopStore, MirroredThreadMeta } from "../engine/store"
import { errorMessage } from "../platform/errors"
import type { Send } from "../platform/handlers"
import { withoutHandoff } from "../engine/handoff"
import { refAgent, refSession, type Handoff } from "./state"
import { publicSessionId, type Store } from "./store"
import type { Turns } from "./turns"

/** Reads each tab's thread back from `LoopStore` (importing once from its driver on first miss), as the tab shows it. */
export class Transcripts {
  constructor(
    private readonly store: Store,
    private readonly agents: Pick<Agents, "get">,
    private readonly turns: Turns,
    private readonly broadcast: Send,
    private readonly loopStore: LoopStore,
  ) {}

  /** Reads one thread's transcript from `LoopStore` by `threadId`, importing once from its driver if not yet mirrored. */
  async readThread(threadId: string, agentId: AgentId, project: string, nativeSessionId?: string): Promise<ThreadItem[]> {
    if (this.loopStore.hasItemsById(threadId)) return this.loopStore.getItemsById(threadId)
    if (!nativeSessionId) return []
    const items = await this.agents.get(agentId).threads.history(project, nativeSessionId)
    if (items.length) this.loopStore.importItemsById(threadId, items)
    return items
  }

  /** Reads one session's transcript from `LoopStore` if mirrored, else imports once from the driver. */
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

  /** Resolves the source thread row for a `Handoff.from` (immutable `threadId`, or legacy `agent\nsessionId` ref). */
  resolveHandoffSource(from: string): MirroredThreadMeta | undefined {
    const byId = this.loopStore.getThreadById(from)
    if (byId) return byId
    if (from.includes("\n")) return this.loopStore.findByNative(refAgent(from), refSession(from))
    return undefined
  }

  /** Resolves the agent ID that ran the source thread of a handoff. */
  handoffSourceAgent(handoff: Handoff): AgentId {
    const source = this.resolveHandoffSource(handoff.from)
    return source?.driver ?? refAgent(handoff.from)
  }

  /** Sends a tab's thread, then its context reading when the core holds none. A thread that has not started, on this agent or one before, shows nothing. */
  async show(tabId: string, send: Send) {
    const { sessionId, handoff } = this.store.thread(tabId)
    if (!sessionId && !handoff) return
    const still = this.store.watch(tabId)
    const items = await this.read(tabId)
    if (!still()) return
    send(this.message(tabId, items))
    this.fillContext(tabId)
  }

  /**
   * A tab's thread, read back. A thread handed from another agent shows the turns it ran there first, then a
   * handoff. A thread that cannot be read shows empty, and the user is told.
   */
  async read(tabId: string): Promise<ThreadItem[]> {
    const tab = this.store.tab(tabId)
    const row = this.store.threadRow(tabId)
    const thread = this.store.thread(tabId)
    const { sessionId, rewind, handoff } = thread
    if (!sessionId && !handoff) return []
    try {
      const agent = this.store.agentOf(tabId)
      const rawOwn =
        sessionId && row
          ? kept(await this.readThread(row.id, agent, tab.project, row.nativeSessionId), rewind)
          : []
      const own = sessionId ? this.turns.withSummaries(row?.id, rawOwn) : []
      // Until its first turn, a thread goes to the model its tab names.
      return handoff
        ? [...(await this.before(tab.project, handoff)), this.handoffItem(handoff, end(agent, sessionId ? handoff.toModel : tab.model)), ...own]
        : own
    } catch (error) {
      this.broadcast({ type: "error", message: `Comet could not read the thread in “${tab.title}”`, detail: errorMessage(error) })
      return []
    }
  }

  /**
   * The turns a tab's thread ran before it was handed to its agent, which its first message there carries.
   * It throws when they cannot be read, so that message does not go out without them.
   */
  async handedOver(tabId: string): Promise<ThreadItem[]> {
    const handoff = this.store.handoffOf(tabId)
    return handoff ? this.before(this.store.projectOf(tabId), handoff) : []
  }

  /** The thread a handoff continues, after the threads it continues in turn. */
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

  /**
   * A tab's thread as the app takes it, with the context reading the core holds now and the thread it was forked from. The app takes the ring
   * from this message, so a history without the reading would clear it. It is made after the transcript is
   * read, since a reading may arrive while a long transcript is read.
   */
  message(tabId: string, items: readonly ThreadItem[]): CoreMessage {
    const row = this.store.threadRow(tabId)
    const context = row?.context
    const forkedFrom = row?.forkedFrom ? this.resolvePublicId(row.forkedFrom) : undefined
    return { type: "session.history", tabId, items, ...(context ? { context } : {}), ...(forkedFrom ? { forkedFrom } : {}) }
  }

  /**
   * A thread with no context reading gets one now, so its ring shows before its next reply. A thread with a
   * rewind waiting gets none: the agent reads the whole transcript, which still holds the rewound turns.
   */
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
        // The tab may have moved to another thread, or taken a live reading, while the probe ran.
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

  /** The line between a handoff's two agents. It is named after the thread before, which holds one handoff only. */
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

/** A session's items as its thread shows them: up to a rewind that waits, and without handoff or skill wrappers. */
function kept(items: readonly ThreadItem[], rewind: Handoff["rewind"]): ThreadItem[] {
  const cut = rewind ? items.findIndex((item) => item.id === rewind.from) : -1
  return (cut < 0 ? items : items.slice(0, cut)).map((item) => withoutSkill(withoutHandoff(item)))
}

const end = (agent: AgentId, model: string | undefined): HandoffEnd => ({ agent, ...(model ? { model } : {}) })
