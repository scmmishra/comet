import type { BackgroundTask, ThreadEvent } from "@comet/protocol"

/** `holdEnded` says that the last subagent ended, or that the last awaited command left the list or lost its mark. */
export interface WorkEnds { readonly turnEnded: () => void; readonly holdEnded: () => void }
export interface RunningCommand { readonly id: string; readonly label: string; readonly awaited?: true }

export class WorkWatch {
  private turnRuns = false
  private readonly subagents = new Map<string, string>()
  private commands: readonly BackgroundTask[] = []
  // A command is as often a dev server as a wait, so it holds the work only once the agent says it waits on it.
  private readonly awaited = new Set<string>()
  /** `held` says whether work outside the session holds it, such as a task the agent delegated. Its owner says when that ends. */
  constructor(private readonly ends: WorkEnds, private readonly held: () => boolean = () => false) {}

  get subagentIds() { return [...this.subagents.keys()] }
  get background(): RunningCommand[] { return this.commands.map(({ id, label }) => ({ id, label, ...(this.awaited.has(id) ? { awaited: true as const } : {}) })) }
  /** The session itself is done, so a queued message can run, even while outside work holds the run. */
  get sessionSettled() { return !this.turnRuns && !this.subagents.size && !this.awaited.size }
  get settled() { return this.sessionSettled && !this.held() }

  /** Marks commands as awaited, or clears their marks. Returns the ids that are running commands. */
  setAwaited(ids: readonly string[], waiting: boolean): string[] {
    const running = ids.filter((id) => this.commands.some((command) => command.id === id))
    if (waiting) for (const id of running) this.awaited.add(id)
    else this.release(running)
    return running
  }
  clearAwaited() { this.awaited.clear() }
  /** The agent's process is gone. Forgets all that ran in it, and names what held the work. */
  lose(): string[] {
    const lost = [...[...this.subagents.values()].map((name) => `the subagent “${name}”`), ...this.background.flatMap(({ label, awaited }) => (awaited ? [`the command “${label}”`] : []))]
    this.subagents.clear(); this.awaited.clear(); this.commands = []
    return lost
  }

  take(event: ThreadEvent) {
    if (event.kind === "status") { this.turnRuns = event.busy; if (!event.busy) this.ends.turnEnded() }
    if (event.kind === "background") { this.commands = event.tasks; this.release([...this.awaited].filter((id) => !event.tasks.some((task) => task.id === id))) }
    if (event.kind !== "subagent" && event.kind !== "subagent.meta") return
    const { id, status, description } = event.subagent
    if (status === "running") return void this.subagents.set(id, description)
    this.subagents.delete(id)
    if (!this.subagents.size) this.ends.holdEnded()
  }

  private release(ids: readonly string[]) {
    const cleared = ids.filter((id) => this.awaited.delete(id))
    if (cleared.length && !this.awaited.size) this.ends.holdEnded()
  }
}
