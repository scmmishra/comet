import type { EarlierSubagent, Subagent, ThreadEvent } from "@comet/protocol"
import { upsert } from "../engine/turn-items"

type SubagentEvent = Extract<ThreadEvent, { kind: `subagent${"" | ".meta" | ".items" | ".items.remove"}` }>

/** The first of a subagent and those above it whose parent is not in the list. */
function rootOf(list: ReadonlyMap<string, EarlierSubagent>, { id, parentId }: EarlierSubagent): string {
  const parent = parentId === undefined ? undefined : list.get(parentId)
  return parent ? rootOf(list, parent) : id
}

/** The subagents of a live session: this turn's, and the saved tasks of the trees that ended before it. Each method returns what the clients are to hear. */
export class SubagentList {
  private readonly now = new Map<string, Subagent>()
  private readonly earlier: Map<string, EarlierSubagent>
  constructor(saved: readonly EarlierSubagent[] = [], private readonly readSaved: (ids: readonly string[]) => readonly Subagent[] = () => []) { this.earlier = new Map(saved.map((task) => [task.id, task])) }

  get size() { return this.now.size }
  get running() { return [...this.now.values()].some(({ status }) => status === "running") }

  /** One of either in full, as it is now. */
  find(id: string): Subagent | undefined { return this.now.get(id) ?? (this.earlier.has(id) ? this.readSaved([id])[0] : undefined) }

  take(event: SubagentEvent): ThreadEvent[] {
    if (event.kind === "subagent" || event.kind === "subagent.meta") {
      const { subagent } = event, back = this.bringBack(subagent.id)
      this.now.set(subagent.id, { items: this.now.get(subagent.id)?.items ?? [], ...subagent })
      return [...back, event]
    }
    const known = this.now.get(event.id)
    if (!known) return []
    if (event.kind === "subagent.items") {
      const items = [...known.items]
      for (const item of event.items) upsert(items, item)
      this.now.set(event.id, { ...known, items, ...(event.toolUses !== undefined ? { toolUses: event.toolUses } : {}) })
    } else this.now.set(event.id, { ...known, items: known.items.filter(({ id }) => !event.ids.includes(id)) })
    return [event]
  }

  /** A tree stays while anything in it runs or waits for the user. */
  newTurn(): ThreadEvent[] {
    const all = [...this.now.values()], live = new Set(all.flatMap((s) => (s.status === "running" || s.asks !== undefined ? [rootOf(this.now, s)] : [])))
    return this.leave(all.filter((s) => !live.has(rootOf(this.now, s))))
  }
  /** The session closed, so nothing in the list runs any more. */
  clear(): ThreadEvent[] { return this.leave([...this.now.values()]) }
  catchUpEvents(): ThreadEvent[] { return [...this.shown([...this.now.values()]), ...(this.earlier.size ? [this.record()] : [])] }

  // An agent's own subagent is not saved, so it leaves no record.
  private leave(gone: readonly Subagent[]): ThreadEvent[] {
    if (!gone.length) return []
    const tasks = gone.filter(({ agent }) => agent)
    for (const { id } of gone) this.now.delete(id)
    for (const { items: _, prompt: __, ...task } of tasks) this.earlier.set(task.id, task)
    return [{ kind: "subagents.drop", ids: gone.map(({ id }) => id) }, ...(tasks.length ? [this.record()] : [])]
  }
  // A task that goes on brings its whole tree along, so no task shows away from its parent.
  private bringBack(id: string): ThreadEvent[] {
    const task = this.earlier.get(id)
    if (!task) return []
    const root = rootOf(this.earlier, task), tree = this.readSaved([...this.earlier.values()].flatMap((s) => (rootOf(this.earlier, s) === root ? [s.id] : [])))
    for (const s of tree) { this.earlier.delete(s.id); this.now.set(s.id, s) }
    return [...this.shown(tree), this.record()]
  }
  private shown(list: readonly Subagent[]): ThreadEvent[] { return list.map((subagent) => ({ kind: "subagent", subagent })) }
  private record(): ThreadEvent { return { kind: "subagents.earlier", subagents: [...this.earlier.values()].sort((a, b) => b.startedAt - a.startedAt) } }
}
