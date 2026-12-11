import { choice, expect, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import type { CoreMessage, StepKind, ThreadItem, ThreadRow } from "@comet/protocol"
import { ThreadRows, threadRows } from "../../src/desktop/thread-rows"

const STEP_KINDS: readonly StepKind[] = ["command", "edit", "read", "search", "web", "other"]
const COMPACTION = ["running", "done", "failed", "stopped"] as const

const itemSpec = g.object({ kind: g.int(0, 12), variant: g.int(0, 5), flag: g.bool(), other: g.bool() })
type ItemSpec = { kind: number; variant: number; flag: boolean; other: boolean }

function itemFrom({ kind, variant, flag, other }: ItemSpec, id: string): ThreadItem {
  switch (kind) {
    case 0: return { type: "user", id, text: flag ? "/compact" : `prompt ${id}`, at: 1000 + variant }
    case 1: return { type: "handoff", id, from: { agent: "claude", model: "opus" }, to: { agent: "codex" } }
    case 2: return { type: "thinking", id, text: `thought ${id}`, kind: "thought", label: `Thinking ${id}` }
    case 3: {
      const stepKind = STEP_KINDS[variant]!
      return {
        type: "tool", id, name: "Tool", summary: `summary ${id}`, kind: stepKind, label: `Label ${id}`,
        ...(stepKind === "read" || stepKind === "edit" ? { file: `src/${id}.ts` } : {}),
        ...(flag ? { result: { output: "ok", isError: other } } : {}),
      }
    }
    case 4: return { type: "text", id, text: flag ? "Done." : "A ".repeat(40 + variant * 20) + id, done: other, at: 1000 + variant }
    case 5: return { type: "permission", id, requestId: `req-${id}`, tool: "Bash", kind: "command", detail: "echo hi", allowSession: true, ...(flag ? { answered: true } : {}) }
    case 6: return { type: "question", id, requestId: `q-${id}`, questions: [{ header: "Q", question: "Pick?", options: [{ label: "Yes" }], multiSelect: false }] }
    case 7: return { type: "visual", id, title: "Chart", parts: [{ type: "markdown", text: "| a | b |" }] }
    case 8: return { type: "error", id, message: `error ${id}` }
    case 9: return { type: "notice", id, text: `notice ${id}`, warning: flag }
    case 10: return { type: "compaction", id, status: COMPACTION[variant % COMPACTION.length]! }
    case 11: return { type: "result", id, durationMs: 10 + variant, isError: flag, stopped: other }
    default: return { type: "changes", id, files: [{ path: `src/${id}.ts`, status: "modified", additions: 1, deletions: 0 }] }
  }
}

type Act =
  | { op: "history"; items: ItemSpec[]; prepare: boolean }
  | { op: "add"; item: ItemSpec }
  | { op: "update"; index: number; item: ItemSpec }
  | { op: "remove"; indices: number[] }
  | { op: "status" }

const TAB = "tab-1"

// What a client does with the row messages the core sends it.
function applyRows(current: ThreadRow[], message: CoreMessage | undefined): ThreadRow[] {
  if (!message) return current
  if (message.type === "session.history") return message.rows ? [...message.rows] : current
  if (message.type === "session.rows") return [...message.rows]
  if (message.type === "session.rows.patch") return [...current.slice(0, message.from), ...message.rows]
  return current
}

class RowsWorld {
  readonly tracker = new ThreadRows()
  items: ThreadItem[] = []
  busy = false
  clientRows: ThreadRow[] = []
  private nextId = 1

  private id = () => `i${this.nextId++}`
  private event(event: Extract<CoreMessage, { type: "session.event" }>["event"]) {
    this.clientRows = applyRows(this.clientRows, this.tracker.after({ type: "session.event", tabId: TAB, event }))
  }

  perform(a: Act) {
    switch (a.op) {
      case "history": {
        this.items = a.items.map((spec) => itemFrom(spec, this.id()))
        this.busy = false
        const history: CoreMessage = { type: "session.history", tabId: TAB, items: this.items }
        // A history goes out prepared, with rows, or bare, with the rows in a message after it.
        const sent = a.prepare ? this.tracker.prepare(history) : history
        if (a.prepare) this.clientRows = applyRows(this.clientRows, sent)
        this.clientRows = applyRows(this.clientRows, this.tracker.after(sent))
        return
      }
      case "add": {
        const item = itemFrom(a.item, this.id())
        this.items = [...this.items, item]
        return this.event({ kind: "item", item })
      }
      case "update": {
        const target = this.items[a.index]
        if (!target) return
        const item = target.type === "permission" ? { ...target, answered: !target.answered } : itemFrom(a.item, target.id)
        this.items = this.items.map((entry, i) => (i === a.index ? item : entry))
        return this.event({ kind: "item", item })
      }
      case "remove": {
        const ids = a.indices.flatMap((i) => (this.items[i] ? [this.items[i]!.id] : []))
        const gone = new Set(ids)
        this.items = this.items.filter((entry) => !gone.has(entry.id))
        return this.event({ kind: "items.remove", ids })
      }
      case "status":
        this.busy = !this.busy
        return this.event({ kind: "status", busy: this.busy })
    }
  }
}

const rowsHost = host<RowsWorld, Act, null, { items: number; rows: number; busy: boolean }>({
  open: () => new RowsWorld(),
  act(world, a) {
    world.perform(a)
    return null
  },
  observe: (world) => ({ items: world.items.length, rows: world.clientRows.length, busy: world.busy }),
})

export default test<Act, undefined, { rows: typeof rowsHost }>({
  id: "thread-rows",
  description: "The rows a client builds from session.rows.patch always equal threadRows(items, busy)",
  maxSteps: 40,
  hosts: { rows: rowsHost },
  choices(w): Choice<Act>[] {
    const { items } = w.apps.rows
    const out: Choice<Act>[] = [
      generated<Act>("history", g.object({ op: "history", items: g.array(itemSpec, { maxLen: 5 }), prepare: g.bool() }), 1),
      generated<Act>("add", g.object({ op: "add", item: itemSpec }), 5),
      choice<Act>({ op: "status" }, 1),
    ]
    if (items.length) {
      const index = g.int(0, items.length - 1)
      out.push(
        generated<Act>("update", g.object({ op: "update", index, item: itemSpec }), 2),
        generated<Act>("remove", g.object({ op: "remove", indices: g.array(index, { minLen: 1, maxLen: 3 }) }), 2),
      )
    }
    return out
  },
  act(w, a) {
    w.hosts.rows.send(a)
  },
  check(w) {
    const world = w.apps.rows
    expect(world.clientRows, "rows-match-items").toEqual(threadRows(world.items, world.busy))
  },
})
