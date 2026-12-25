import type { ThreadEvent } from "@comet/protocol"

export interface WorkEnds { readonly turnEnded: () => void; readonly subagentsEnded: () => void }

export class WorkWatch {
  private turnRuns = false
  private readonly subagents = new Set<string>()
  constructor(private readonly ends: WorkEnds) {}

  get subagentIds() { return [...this.subagents] }
  get settled() { return !this.turnRuns && !this.subagents.size }

  take(event: ThreadEvent) {
    if (event.kind === "status") { this.turnRuns = event.busy; if (!event.busy) this.ends.turnEnded() }
    if (event.kind !== "subagent" && event.kind !== "subagent.meta") return
    const { id, status } = event.subagent
    if (status === "running") return void this.subagents.add(id)
    this.subagents.delete(id)
    if (!this.subagents.size) this.ends.subagentsEnded()
  }
}
