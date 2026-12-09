import type { AgentId, CoreMessage, HandoffEnd, ThreadItem } from "@comet/protocol"
import type { Agents } from "../engine/registry"
import { withoutSkill } from "../engine/skills/expand"
import type { LoopStore } from "../engine/store"
import { errorMessage } from "../platform/errors"
import type { Send } from "../platform/handlers"
import { withoutHandoff } from "../engine/handoff"
import { refAgent, refSession, threadRef, type Handoff } from "./state"
import type { Store } from "./store"
import type { Turns } from "./turns"

/** Reads each tab's thread back from its agent's transcript, as the tab shows it. */
export class Transcripts {
  constructor(
    private readonly store: Store,
    private readonly agents: Pick<Agents, "get">,
    private readonly turns: Turns,
    private readonly broadcast: Send,
    private readonly loopStore: LoopStore,
  ) {}

  /** Reads one session's transcript from `LoopStore` if mirrored, else imports once from the driver. */
  async readSession(agentId: AgentId, project: string, sessionId: string): Promise<ThreadItem[]> {
    if (this.loopStore.hasItems(agentId, sessionId)) return this.loopStore.getItems(agentId, sessionId)
    const items = await this.agents.get(agentId).threads.history(project, sessionId)
    if (items.length) this.loopStore.importItems(agentId, sessionId, project, items)
    return items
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
    const thread = this.store.thread(tabId)
    const { sessionId, rewind } = thread
    const handoff = this.store.handoffOf(tabId)
    if (!sessionId && !handoff) return []
    let items: ThreadItem[] = []
    try {
      const agent = this.store.agentOf(tabId)
      const rawOwn = sessionId ? kept(await this.readSession(agent, tab.project, sessionId), rewind) : []
      const own = sessionId ? this.turns.withSummaries(thread, rawOwn, { agent, sessionId }) : []
      // Until its first turn, a thread goes to the model its tab names.
      return handoff ? [...(await this.before(tab.project, handoff, thread)), handoffItem(handoff, end(agent, sessionId ? handoff.toModel : tab.model)), ...own] : own
    } catch (error) {
      this.broadcast({ type: "error", message: `Comet could not read the thread in “${tab.title}”`, detail: errorMessage(error) })
      return this.turns.withSummaries(thread, items)
    }
  }

  /**
   * The turns a tab's thread ran before it was handed to its agent, which its first message there carries.
   * It throws when they cannot be read, so that message does not go out without them.
   */
  async handedOver(tabId: string): Promise<ThreadItem[]> {
    const handoff = this.store.handoffOf(tabId)
    return handoff ? this.before(this.store.projectOf(tabId), handoff, this.store.thread(tabId)) : []
  }

  /** The thread a handoff continues, after the threads it continues in turn. */
  private async before(project: string, { from, rewind }: Handoff, thread: ReturnType<Store["thread"]>): Promise<ThreadItem[]> {
    const agent = refAgent(from)
    const sessionId = refSession(from)
    const raw = kept(await this.readSession(agent, project, sessionId), rewind)
    const items = this.turns.withSummaries(thread, raw, { agent, sessionId })
    const earlier = this.store.saved.handoffs[from]
    return earlier ? [...(await this.before(project, earlier, thread)), handoffItem(earlier, end(agent, earlier.toModel)), ...items] : items
  }

  /**
   * A tab's thread as the app takes it, with the context reading the core holds now and the thread it was forked from. The app takes the ring
   * from this message, so a history without the reading would clear it. It is made after the transcript is
   * read, since a reading may arrive while a long transcript is read.
   */
  message(tabId: string, items: readonly ThreadItem[]): CoreMessage {
    const { context, sessionId } = this.store.thread(tabId)
    const source = sessionId && this.store.saved.forks[threadRef(this.store.agentOf(tabId), sessionId)]
    return { type: "session.history", tabId, items, ...(context ? { context } : {}), ...(source ? { forkedFrom: refSession(source) } : {}) }
  }

  /**
   * A thread with no context reading gets one now, so its ring shows before its next reply. A thread with a
   * rewind waiting gets none: the agent reads the whole transcript, which still holds the rewound turns.
   */
  fillContext(tabId: string) {
    const tab = this.store.findTab(tabId)
    const { sessionId, context: known, rewind } = this.store.thread(tabId)
    const still = this.store.watch(tabId)
    if (!tab || !sessionId || known || rewind) return
    const read = async () => this.agents.get(this.store.agentOf(tabId)).threads.context(tab.project, sessionId)
    void read().catch(() => undefined).then((context) => {
      // The tab may have moved to another thread, or taken a live reading, while the probe ran.
      if (!context || !still() || this.store.thread(tabId).context) return
      this.store.updateThread(tabId, { context })
      this.broadcast({ type: "session.event", tabId, event: { kind: "context", reading: context } })
    })
  }
}

/** A session's items as its thread shows them: up to a rewind that waits, and without handoff or skill wrappers. */
function kept(items: readonly ThreadItem[], rewind: Handoff["rewind"]): ThreadItem[] {
  const cut = rewind ? items.findIndex((item) => item.id === rewind.from) : -1
  return (cut < 0 ? items : items.slice(0, cut)).map((item) => withoutSkill(withoutHandoff(item)))
}

/** The line between a handoff's two agents. It is named after the thread before, which holds one handoff only. */
const handoffItem = ({ from, fromModel }: Handoff, to: HandoffEnd): ThreadItem => ({
  type: "handoff",
  id: `handoff:${refAgent(from)}:${refSession(from)}`,
  from: end(refAgent(from), fromModel),
  to,
})

const end = (agent: AgentId, model: string | undefined): HandoffEnd => ({ agent, ...(model ? { model } : {}) })
