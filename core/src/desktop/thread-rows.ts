import { isCompactCommand, isStep, type CoreMessage, type ItemRow, type Step, type StepGroup, type StepKind, type ThreadItem, type ThreadRow } from "@comet/protocol"

interface LiveGroup {
  readonly rowIndex: number
  readonly id: string
  steps: string[]
  readonly counts: Map<StepKind, number>
  readonly files: Map<"read" | "edit", Set<string>>
  stepCount: number
}
interface LiveTail {
  readonly openerId?: string
  readonly isCompact: boolean
  bodyCount: number
  lastGroup?: LiveGroup
}
interface TabState {
  items: ThreadItem[]
  indexById: Map<string, number>
  busy: boolean
  tailStart: number
  prefixRows: ThreadRow[]
  tailRows: ThreadRow[]
  liveTail?: LiveTail
  prefixDirty: boolean
}

const PRIORITY: StepKind[] = ["command", "edit", "read", "search", "web", "other"]
const PHRASES: Partial<Record<StepKind, readonly [one: string, many: string]>> = {
  command: ["ran a command", "ran N commands"], edit: ["changed a file", "changed N files"], read: ["read a file", "read N files"],
  search: ["searched code once", "searched code N times"], web: ["searched the web once", "searched the web N times"], other: ["used a tool", "used N tools"],
}
const STRUCTURE = /^#{1,6}\s+\S|^```|^\|.+\|\s*$/m, LIST_ITEM = /^\s*(?:[-*+]|\d+\.)\s+\S/gm
const staysOut = (i: ThreadItem) => i.type === "error" || (i.type === "notice" && i.warning) || i.type === "compaction" || i.type === "permission" || i.type === "visual"
const shown = (i: ThreadItem) => !(i.type === "question" || (i.type === "permission" && i.answered))
const isBoundary = (i: ThreadItem) => i.type === "user" || i.type === "handoff"
const itemRow = (i: ThreadItem): ItemRow => ({ type: "item", id: i.id })
const indexItems = (items: readonly ThreadItem[]) => new Map(items.map((item, i) => [item.id, i]))
const lastBoundary = (items: readonly ThreadItem[]) => { for (let i = items.length - 1; i >= 0; i--) if (isBoundary(items[i]!)) return i; return 0 }
const resetPrefix = (t: TabState) => { t.tailStart = 0; t.prefixRows = []; t.prefixDirty = true }

const sameSteps = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((s, i) => s === b[i])
function sameRow(a: ThreadRow, b: ThreadRow): boolean {
  if (a === b) return true
  if (a.type !== b.type || a.id !== b.id) return false
  if (a.type === "item") return true
  if (a.type === "working") return a.since === (b as typeof a).since
  if (a.type === "group") { const o = b as typeof a; return a.live === o.live && a.summary === o.summary && sameSteps(a.steps, o.steps) }
  const o = b as Extract<ThreadRow, { type: "fold" }>
  return a.durationMs === o.durationMs && a.stopped === o.stopped && a.rows.length === o.rows.length && a.rows.every((r, i) => sameRow(r, o.rows[i]!))
}

function sameLiveShape(prev: ThreadItem, next: ThreadItem): boolean {
  if (prev.type !== next.type || prev.type === "user" || shown(prev) !== shown(next)) return false
  if (prev.type !== "tool") return true
  const other = next as Extract<ThreadItem, { type: "tool" }>
  return prev.kind === other.kind && ((prev.kind !== "read" && prev.kind !== "edit") || (prev.file ?? prev.summary) === (other.file ?? other.summary))
}

function buildLiveTail(tailItems: readonly ThreadItem[], tailRows: readonly ThreadRow[]): LiveTail | undefined {
  const first = tailItems[0], opener = first?.type === "user" ? first : undefined, isCompact = !!opener && isCompactCommand(opener.text)
  const rest = tailItems.slice(first && isBoundary(first) ? 1 : 0).filter(shown)
  const body = rest.filter((i) => i.type !== "result" && i.type !== "changes")
  if (rest.some((i) => i.type === "changes") || (isCompact && body.some((i) => i.type === "compaction"))) return undefined
  let lastGroup: LiveGroup | undefined
  const lastRow = tailRows.at(-1)
  if (lastRow?.type === "group") {
    const run: Step[] = []
    for (let i = body.length - 1; i >= 0 && isStep(body[i]!); i--) run.push(body[i] as Step)
    run.reverse()
    const counts = new Map<StepKind, number>(), files = new Map<"read" | "edit", Set<string>>([["read", new Set()], ["edit", new Set()]])
    for (const s of run) addStepCounts(counts, files, s)
    lastGroup = { rowIndex: tailRows.length - 1, id: lastRow.id, steps: [...lastRow.steps], counts, files, stepCount: run.length }
  }
  return { openerId: opener?.id, isCompact, bodyCount: body.length, lastGroup }
}

function answerBefore(body: readonly ThreadItem[]): ThreadItem | undefined {
  let last = body.length - 1
  while (last >= 0 && body[last]!.type === "compaction") last--
  if (body[last]?.type !== "text") return undefined
  const signOff = (body[last] as Extract<ThreadItem, { type: "text" }>).text.trim()
  if (signOff.length > 260 || STRUCTURE.test(signOff) || (signOff.match(LIST_ITEM)?.length ?? 0) >= 2) return undefined
  let tools = 0
  for (let i = last - 1; i >= 0; i--) {
    const item = body[i]!
    if (item.type === "thinking" || (item.type === "tool" && ++tools <= 4)) continue
    if (item.type !== "text") return undefined
    const text = item.text.trim()
    if (text.length >= 180) return text.length >= signOff.length * 1.5 ? item : undefined
  }
  return undefined
}

function grouped(items: readonly ThreadItem[], live: boolean): (ItemRow | StepGroup)[] {
  const out: (ItemRow | Step[])[] = []
  for (const item of items) { const last = out.at(-1); if (!isStep(item)) out.push(itemRow(item)); else if (Array.isArray(last)) last.push(item); else out.push([item]) }
  return out.map((row, idx) => Array.isArray(row) ? { type: "group", id: `group:${row[0]!.id}`, steps: row.map((s) => s.id), live: live && idx === out.length - 1, summary: groupSummary(row) } : row)
}

export function threadRows(items: readonly ThreadItem[], busy: boolean): ThreadRow[] {
  const out: ThreadRow[] = []
  let opener: Extract<ThreadItem, { type: "user" }> | undefined, turn: ThreadItem[] = []
  const close = (finished: boolean) => {
    const result = turn.find((i): i is Extract<ThreadItem, { type: "result" }> => i.type === "result")
    const summary = turn.filter((i) => i.type === "changes").map(itemRow)
    const body = turn.filter((i) => i.type !== "result" && i.type !== "changes")
    const id = opener?.id ?? body[0]?.id ?? "start"
    turn = []
    if (opener && isCompactCommand(opener.text) && body.some((i) => i.type === "compaction")) { out.pop(); return out.push(...body.filter((i) => !isStep(i)).map(itemRow), ...summary) }
    if (!finished) return out.push({ type: "working", id: `working:${id}`, ...(opener?.at ? { since: opener.at } : {}) }, ...grouped(body, true), ...summary)
    let end = body.length
    while (end > 0 && (body[end - 1]!.type === "text" || body[end - 1]!.type === "visual" || body[end - 1]!.type === "compaction")) end--
    const answer = answerBefore(body), inView = (i: ThreadItem) => i === answer || staysOut(i), work = body.slice(0, end).filter((i) => !inView(i))
    if (work.length) out.push({ type: "fold", id: `fold:${id}`, rows: grouped(work, false), ...(result ? { durationMs: result.durationMs } : {}), stopped: !!result?.stopped })
    out.push(...body.slice(0, end).filter(inView).map(itemRow), ...body.slice(end).map(itemRow), ...summary)
  }
  for (const item of items.filter(shown)) {
    if (isBoundary(item)) { if (opener || turn.length) close(true); opener = item.type === "user" ? item : undefined; out.push(itemRow(item)) }
    else turn.push(item)
  }
  if (busy || turn.length) close(!busy)
  return out
}

export class ThreadRows {
  private readonly threads = new Map<string, TabState>()
  forget(tabId: string) { this.threads.delete(tabId) }
  prepare(message: CoreMessage): CoreMessage { return message.type === "session.history" ? { ...message, rows: this.seed(message.tabId, message.items).rows } : message }

  after(message: CoreMessage): CoreMessage | undefined {
    if (message.type === "session.history") return message.rows !== undefined ? undefined : { type: "session.rows", tabId: message.tabId, rows: this.seed(message.tabId, message.items).rows }
    if (message.type !== "session.event") return undefined
    const { tabId, event } = message, thread = this.threads.get(tabId) ?? this.seed(tabId, []).thread
    if (event.kind === "item") {
      const idx = thread.indexById.get(event.item.id)
      if (idx === undefined) {
        if (thread.busy && !thread.prefixDirty && thread.liveTail && !isBoundary(event.item)) {
          const applied = this.appendLive(tabId, thread, event.item)
          if (applied) { thread.indexById.set(event.item.id, thread.items.length); thread.items.push(event.item); return applied.message }
        }
        thread.liveTail = undefined; thread.indexById.set(event.item.id, thread.items.length); thread.items.push(event.item)
      } else {
        const prev = thread.items[idx]!
        if (thread.busy && !thread.prefixDirty && (idx > thread.tailStart || (idx === thread.tailStart && thread.prefixRows.length === 0)) && sameLiveShape(prev, event.item)) {
          thread.items[idx] = event.item
          return undefined
        }
        thread.liveTail = undefined
        if (idx < thread.tailStart || (idx === thread.tailStart && !isBoundary(event.item))) resetPrefix(thread)
        thread.items[idx] = event.item
      }
    } else if (event.kind === "items.remove") {
      const minIdx = event.ids.reduce((min, id) => Math.min(min, thread.indexById.get(id) ?? Infinity), Infinity)
      if (minIdx === Infinity) return undefined
      thread.liveTail = undefined
      if (minIdx <= thread.tailStart) resetPrefix(thread)
      const ids = new Set(event.ids)
      thread.items = thread.items.filter((i) => !ids.has(i.id))
      thread.indexById = indexItems(thread.items)
    } else if (event.kind === "status") {
      thread.liveTail = undefined
      thread.busy = event.busy
    } else return undefined
    return this.diff(tabId, thread)
  }

  private appendLive(tabId: string, thread: TabState, next: ThreadItem): { readonly message: CoreMessage | undefined } | undefined {
    const live = thread.liveTail!
    if (next.type === "changes" || (next.type === "compaction" && live.isCompact)) return undefined
    if (!shown(next) || next.type === "result") return { message: undefined }
    if (live.openerId === undefined && live.bodyCount === 0) return undefined
    live.bodyCount++
    if (isStep(next)) {
      if (live.lastGroup) {
        const g = live.lastGroup
        g.steps = [...g.steps, next.id]
        g.stepCount++
        addStepCounts(g.counts, g.files, next)
        const row: StepGroup = { type: "group", id: g.id, steps: g.steps, live: true, summary: summaryFromCounts(g.counts, g.files, g.stepCount) }
        thread.tailRows[g.rowIndex] = row
        const from = thread.prefixRows.length + g.rowIndex
        return { message: from > 0 ? { type: "session.rows.patch", tabId, from, rows: [row] } : { type: "session.rows", tabId, rows: [...thread.tailRows] } }
      }
      const counts = new Map<StepKind, number>(), files = new Map<"read" | "edit", Set<string>>([["read", new Set()], ["edit", new Set()]])
      addStepCounts(counts, files, next)
      const rowIndex = thread.tailRows.length, g: LiveGroup = { rowIndex, id: `group:${next.id}`, steps: [next.id], counts, files, stepCount: 1 }
      const row: StepGroup = { type: "group", id: g.id, steps: g.steps, live: true, summary: summaryFromCounts(counts, files, 1) }
      live.lastGroup = g
      thread.tailRows.push(row)
      const from = thread.prefixRows.length + rowIndex
      return { message: from > 0 ? { type: "session.rows.patch", tabId, from, rows: [row] } : { type: "session.rows", tabId, rows: [...thread.tailRows] } }
    }
    const rows: ThreadRow[] = []
    let fromIndex = thread.tailRows.length
    if (live.lastGroup) {
      const prev = live.lastGroup, closedGroup: StepGroup = { ...(thread.tailRows[prev.rowIndex] as StepGroup), live: false }
      thread.tailRows[prev.rowIndex] = closedGroup
      fromIndex = prev.rowIndex
      rows.push(closedGroup)
      live.lastGroup = undefined
    }
    const added = itemRow(next)
    thread.tailRows.push(added)
    rows.push(added)
    const from = thread.prefixRows.length + fromIndex
    return { message: from > 0 ? { type: "session.rows.patch", tabId, from, rows } : { type: "session.rows", tabId, rows: [...thread.tailRows] } }
  }

  private seed(tabId: string, source: readonly ThreadItem[]) {
    const items = [...source], tailStart = lastBoundary(items)
    const prefixRows = tailStart > 0 ? threadRows(items.slice(0, tailStart), false) : []
    const tailRows = threadRows(items.slice(tailStart), false)
    const thread: TabState = { items, indexById: indexItems(items), busy: false, tailStart, prefixRows, tailRows, prefixDirty: false }
    this.threads.set(tabId, thread)
    return { thread, rows: prefixRows.length ? [...prefixRows, ...tailRows] : [...tailRows] }
  }

  private diff(tabId: string, thread: TabState): CoreMessage | undefined {
    const prevPrefixLen = thread.prefixRows.length, prevTailRows = thread.tailRows, nextTail = lastBoundary(thread.items)
    let newlyClosed: ThreadRow[] | undefined
    if (nextTail > thread.tailStart) {
      newlyClosed = threadRows(thread.items.slice(thread.tailStart, nextTail), false)
      thread.prefixRows.push(...newlyClosed); thread.tailStart = nextTail
    }
    const tailItems = thread.items.slice(thread.tailStart)
    const tailRows = threadRows(tailItems, thread.busy)
    thread.tailRows = tailRows
    thread.liveTail = thread.busy ? buildLiveTail(tailItems, tailRows) : undefined
    if (thread.prefixDirty) { thread.prefixDirty = false; return { type: "session.rows", tabId, rows: thread.prefixRows.length ? [...thread.prefixRows, ...tailRows] : [...tailRows] } }
    const nextSuffixRows = newlyClosed ? [...newlyClosed, ...tailRows] : tailRows
    let offset = 0
    while (offset < prevTailRows.length && offset < nextSuffixRows.length && sameRow(prevTailRows[offset]!, nextSuffixRows[offset]!)) offset++
    if (offset === prevTailRows.length && offset === nextSuffixRows.length) return undefined
    const from = prevPrefixLen + offset, rows = offset === 0 ? [...nextSuffixRows] : nextSuffixRows.slice(offset)
    return from > 0 ? { type: "session.rows.patch", tabId, from, rows } : { type: "session.rows", tabId, rows }
  }
}

function addStepCounts(counts: Map<StepKind, number>, files: Map<"read" | "edit", Set<string>>, step: Step) {
  if (step.type !== "tool") return
  counts.set(step.kind, (counts.get(step.kind) ?? 0) + 1)
  if (step.kind === "read" || step.kind === "edit") files.get(step.kind)!.add(step.file ?? step.summary)
}

function summaryFromCounts(counts: ReadonlyMap<StepKind, number>, files: ReadonlyMap<"read" | "edit", ReadonlySet<string>>, stepCount: number): string {
  if (!counts.size) return stepCount > 1 ? `Thought (×${stepCount})` : "Thought"
  const named = new Set([...counts.keys()].sort((a, b) => PRIORITY.indexOf(a) - PRIORITY.indexOf(b)).slice(0, 2))
  const parts: string[] = []; let others = 0
  for (const [kind, rawCount] of counts) {
    if (!named.has(kind)) { others += rawCount; continue }
    const count = kind === "read" || kind === "edit" ? files.get(kind)!.size : rawCount
    const [one, many] = PHRASES[kind] ?? PHRASES.other!
    parts.push(count === 1 ? one : many.replace("N", String(count)))
  }
  if (others) parts.push(others === 1 ? "performed 1 other action" : `performed ${others} other actions`)
  const joined = parts.length < 3 ? parts.join(" and ") : `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`
  return joined.charAt(0).toUpperCase() + joined.slice(1)
}

function groupSummary(steps: readonly Step[]): string {
  const counts = new Map<StepKind, number>(), files = new Map<"read" | "edit", Set<string>>([["read", new Set()], ["edit", new Set()]])
  for (const s of steps) addStepCounts(counts, files, s)
  return summaryFromCounts(counts, files, steps.length)
}
