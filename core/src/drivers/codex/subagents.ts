import type { Subagent, ThreadEvent } from "@comet/protocol"
import { NULL_PRESENTER, type CometToolPresenter } from "../../engine/driver"
import { SubagentTracker } from "../../engine/subagents"
import { firstLine } from "../../platform/text"
import { agentName, SPAWN_AGENT, threadItems } from "./items"
import type { AgentState, CodexItem, CodexTurn } from "./protocol"

const STATUSES: Record<AgentState["status"], Subagent["status"]> = { pendingInit: "running", running: "running", interrupted: "stopped", shutdown: "stopped", completed: "completed", errored: "failed", notFound: "failed" }
const TURN_ENDS: Record<CodexTurn["status"], Subagent["status"]> = { completed: "completed", failed: "failed", interrupted: "stopped", inProgress: "running" }

export class CodexSubagents {
  private readonly tracker: SubagentTracker
  constructor(private readonly dir: string, emit: (event: ThreadEvent) => void, private readonly presenter: CometToolPresenter = NULL_PRESENTER) { this.tracker = new SubagentTracker(emit) }
  get running() { return this.tracker.running }
  stopRunning(now = Date.now()) { this.tracker.stopRunning(now) }

  item(item: CodexItem, now = Date.now()) {
    if (item.type === "collabAgentToolCall") {
      if (item.tool === SPAWN_AGENT) {
        for (const id of item.receiverThreadIds) this.tracker.open(id, { description: firstLine(item.prompt ?? "") || "Agent", ...(item.prompt?.trim() ? { prompt: item.prompt } : {}), background: true, startedAt: now })
      }
      for (const [id, state] of Object.entries(item.agentsStates ?? {})) if (this.tracker.has(id)) this.setState(id, STATUSES[state.status] ?? "running", now, state.message?.trim())
    } else if (item.type === "subAgentActivity") {
      if (item.kind === "started") this.tracker.open(item.agentThreadId, { description: agentName(item.agentPath), background: true, startedAt: now })
      else if (item.kind === "completed" || item.kind === "interrupted") this.setState(item.agentThreadId, item.kind === "completed" ? "completed" : "stopped", now)
    }
  }

  notify(threadId: string, method: string, params: Readonly<Record<string, unknown>>, now = Date.now()) {
    if (!this.tracker.has(threadId)) return
    if (method === "turn/started") return void this.tracker.reopen(threadId)
    if (method === "turn/completed") return void this.setState(threadId, TURN_ENDS[(params.turn as CodexTurn).status], now)
    if (method === "item/started" || method === "item/completed") this.tracker.addItems(threadId, threadItems(this.dir, params.item as CodexItem, method === "item/completed", method === "item/completed" ? now : undefined, this.presenter), true)
  }

  private setState(id: string, status: Subagent["status"], now: number, summary?: string) {
    const extra = summary ? { summary } : {}
    if (status === "running") this.tracker.reopen(id, extra); else this.tracker.end(id, status, now, extra)
  }
}
