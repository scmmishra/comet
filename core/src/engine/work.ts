import type { BackgroundTask, ThreadEvent } from "@comet/protocol"

/** `holdEnded` says that the last subagent ended, or that the last awaited command left the list or lost its mark. */
export interface WorkEnds { readonly turnEnded: () => void; readonly holdEnded: () => void }
export interface RunningCommand { readonly id: string; readonly label: string; readonly awaited?: true }

export class WorkWatch {
  private turnRuns = false
  private readonly subagents = new Set<string>()
  private commands: readonly BackgroundTask[] = []
  // A command is as often a dev server as a wait, so it holds the work only once the agent says it waits on it.
  private readonly awaited = new Set<string>()
  constructor(private readonly ends: WorkEnds) {}

  get subagentIds() { return [...this.subagents] }
  get background(): RunningCommand[] { return this.commands.map(({ id, label }) => ({ id, label, ...(this.awaited.has(id) ? { awaited: true as const } : {}) })) }
  get settled() { return !this.turnRuns && !this.subagents.size && !this.awaited.size }

  /** Marks commands as awaited, or clears their marks. Returns the ids that are running commands. */
  setAwaited(ids: readonly string[], waiting: boolean): string[] {
    const running = ids.filter((id) => this.commands.some((command) => command.id === id))
    if (waiting) for (const id of running) this.awaited.add(id)
    else this.release(running)
    return running
  }
  clearAwaited() { this.awaited.clear() }

  take(event: ThreadEvent) {
    if (event.kind === "status") { this.turnRuns = event.busy; if (!event.busy) this.ends.turnEnded() }
    if (event.kind === "background") { this.commands = event.tasks; this.release([...this.awaited].filter((id) => !event.tasks.some((task) => task.id === id))) }
    if (event.kind !== "subagent" && event.kind !== "subagent.meta") return
    const { id, status } = event.subagent
    if (status === "running") return void this.subagents.add(id)
    this.subagents.delete(id)
    if (!this.subagents.size) this.ends.holdEnded()
  }

  private release(ids: readonly string[]) {
    const cleared = ids.filter((id) => this.awaited.delete(id))
    if (cleared.length && !this.awaited.size) this.ends.holdEnded()
  }
}
