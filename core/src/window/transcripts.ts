import type { CoreMessage, ThreadItem } from "@comet/protocol"
import type { Agents } from "../agents/registry"
import { errorMessage } from "../errors"
import type { Send } from "../handlers"
import { refSession, threadRef } from "./state"
import type { Store } from "./store"
import type { Turns } from "./turns"

/** Reads each tab's thread back from its agent's transcript, as the tab shows it. */
export class Transcripts {
  constructor(
    private readonly store: Store,
    private readonly agents: Pick<Agents, "get">,
    private readonly turns: Turns,
    private readonly broadcast: Send,
  ) {}

  /** Sends a tab's thread, then its context reading when the core holds none. A thread that has not started shows nothing. */
  async show(tabId: string, send: Send) {
    if (!this.store.thread(tabId).sessionId) return
    const still = this.store.watch(tabId)
    const items = await this.read(tabId)
    if (!still()) return
    send(this.message(tabId, items))
    this.fillContext(tabId)
  }

  /** A tab's thread, read back. A thread that cannot be read shows empty, and the user is told. */
  async read(tabId: string): Promise<ThreadItem[]> {
    const tab = this.store.tab(tabId)
    const { sessionId } = this.store.thread(tabId)
    if (!sessionId) return []
    let items: ThreadItem[] = []
    try {
      // A thread may have run on an agent this Comet does not have.
      items = await this.agents.get(this.store.agentOf(tabId)).threads.history(tab.project, sessionId)
    } catch (error) {
      this.broadcast({ type: "error", message: `Comet could not read the thread in “${tab.title}”`, detail: errorMessage(error) })
    }
    const thread = this.store.thread(tabId)
    const cut = thread.rewind ? items.findIndex((item) => item.id === thread.rewind!.from) : -1
    return this.turns.withSummaries(thread, cut < 0 ? items : items.slice(0, cut))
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
