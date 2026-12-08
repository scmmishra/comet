import type { Subagent, ThreadEvent, ThreadItem } from "@comet/protocol"
import { firstLine } from "../../text"
import { agentName, SPAWN_AGENT, threadItems } from "./items"
import type { AgentState, CodexItem, CodexTurn } from "./protocol"

/** How each state Codex reports for an agent shows, after T3 Code. */
const STATUSES: Record<AgentState["status"], Subagent["status"]> = {
  pendingInit: "running",
  running: "running",
  interrupted: "stopped",
  shutdown: "stopped",
  completed: "completed",
  errored: "failed",
  notFound: "failed",
}

/** How each end of an agent's turn shows. */
const TURN_ENDS: Record<CodexTurn["status"], Subagent["status"]> = { completed: "completed", failed: "failed", interrupted: "stopped", inProgress: "running" }

/** A subagent with its items, by id, and the ids of its tool calls. */
type Tracked = { subagent: Subagent; readonly items: Map<string, ThreadItem>; readonly tools: Set<string> }

/**
 * The agents Codex starts in a session's thread, each shown as a subagent, after T3 Code. Codex runs each in a
 * thread of its own, whose notifications the session passes on. An agent's steps show in its card, not in the
 * thread. Codex starts an agent and goes on, so each runs in the background. Each change sends the subagent whole.
 */
export class CodexSubagents {
  private readonly byThread = new Map<string, Tracked>()

  constructor(
    private readonly dir: string,
    private readonly emit: (event: ThreadEvent) => void,
  ) {}

  /**
   * An item of the thread or of an agent's thread. A call that starts agents adds them, by their threads. Every
   * collab call reports the state of the agents it names. An agent's own report of an agent it started says
   * when that one started and ended.
   */
  item(item: CodexItem, now = Date.now()) {
    if (item.type === "collabAgentToolCall") {
      if (item.tool === SPAWN_AGENT) for (const id of item.receiverThreadIds) this.start(id, firstLine(item.prompt ?? "") || "Agent", item.prompt, now)
      for (const [id, state] of Object.entries(item.agentsStates ?? {})) this.reported(id, state, now)
    }
    if (item.type === "subAgentActivity") {
      if (item.kind === "started") this.start(item.agentThreadId, agentName(item.agentPath), null, now)
      if (item.kind === "completed" || item.kind === "interrupted") this.ended(item.agentThreadId, item.kind === "completed" ? "completed" : "stopped", now)
    }
  }

  /** A notification from an agent's own thread: its turns, and the items that show what it does. */
  notify(threadId: string, method: string, params: { readonly turn?: unknown; readonly item?: unknown }, now = Date.now()) {
    const tracked = this.byThread.get(threadId)
    if (!tracked) return
    if (method === "turn/started") return this.update(tracked, { status: "running" }, true)
    if (method === "turn/completed") return this.ended(threadId, TURN_ENDS[(params.turn as CodexTurn).status], now)
    if (method !== "item/started" && method !== "item/completed") return
    const shown = threadItems(this.dir, params.item as CodexItem, method === "item/completed", method === "item/completed" ? now : undefined)
    if (!shown.length) return
    for (const found of shown) {
      tracked.items.set(found.id, found)
      if (found.type === "tool") tracked.tools.add(found.id)
    }
    this.update(tracked, { items: [...tracked.items.values()], toolUses: tracked.tools.size })
  }

  /** Ends each agent still running as stopped, once the app-server that ran it is gone. */
  stopRunning(now = Date.now()) {
    for (const tracked of this.byThread.values()) if (tracked.subagent.status === "running") this.update(tracked, { status: "stopped", endedAt: now })
    this.byThread.clear()
  }

  private start(id: string, description: string, prompt: string | null | undefined, now: number) {
    if (this.byThread.has(id)) return
    const subagent: Subagent = { id, description, ...(prompt?.trim() ? { prompt } : {}), status: "running", background: true, startedAt: now, toolUses: 0, items: [] }
    this.byThread.set(id, { subagent, items: new Map(), tools: new Set() })
    this.emit({ kind: "subagent", subagent })
  }

  /** Codex's state for an agent. Its message is the agent's last report, which sums up what it did. */
  private reported(id: string, state: AgentState, now: number) {
    const tracked = this.byThread.get(id)
    if (!tracked) return
    const summary = state.message?.trim()
    const status = STATUSES[state.status] ?? "running"
    if (status === "running") return this.update(tracked, { status, ...(summary ? { summary } : {}) }, true)
    this.ended(id, status, now, summary)
  }

  private ended(id: string, status: Subagent["status"], now: number, summary?: string) {
    const tracked = this.byThread.get(id)
    if (!tracked) return
    this.update(tracked, { status, endedAt: tracked.subagent.endedAt ?? now, ...(summary ? { summary } : {}) })
  }

  /** Sends the subagent with `change`. `reopened` drops its end, since a running agent has none. */
  private update(tracked: Tracked, change: Partial<Subagent>, reopened = false) {
    const { endedAt: _, ...open } = tracked.subagent
    tracked.subagent = { ...(reopened ? open : tracked.subagent), ...change }
    this.emit({ kind: "subagent", subagent: tracked.subagent })
  }
}
