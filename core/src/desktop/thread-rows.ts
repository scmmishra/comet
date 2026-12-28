import { isCompactCommand, isStep, type CoreMessage, type ItemRow, type Step, type StepGroup, type StepKind, type ThreadItem, type ThreadRow } from "@comet/protocol"

interface GroupAccumulator {
  readonly id: string
  steps: string[]
  readonly counts: Map<StepKind, number>
  readonly files: Map<"read" | "edit", Set<string>>
  stepCount: number
}
interface LiveGroup extends GroupAccumulator {
  readonly rowIndex: number
}
interface LiveTail {
  readonly openerId?: string
  readonly isCompact: boolean
  bodyCount: number
  lastGroup?: LiveGroup
}
type LiveAppend = { readonly kind: "fallback" } | { readonly kind: "noop" } | { readonly kind: "patch"; readonly fromIndex: number; readonly rows: ThreadRow[] }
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
const staysOut = (i: ThreadItem) => i.type === "error" || (i.type === "notice" && i.warning) || i.type === "compaction" || i.type === "visual"
// The composer shows what waits for the user.
const shown = (i: ThreadItem) => i.type !== "question" && i.type !== "permission"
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
  if (a.type === "group") { const o = b as typeof a; return a.live === o.live && a.summary === o.summary && a.kind === o.kind && sameSteps(a.steps, o.steps) }
  const o = b as Extract<ThreadRow, { type: "fold" }>
  return a.durationMs === o.durationMs && a.stopped === o.stopped && a.rows.length === o.rows.length && a.rows.every((r, i) => sameRow(r, o.rows[i]!))
}

function sameLiveShape(prev: ThreadItem, next: ThreadItem): boolean {
  if (prev.type !== next.type || prev.type === "user") return false
  if (prev.type !== "tool") return true
  const other = next as Extract<ThreadItem, { type: "tool" }>
  return prev.kind === other.kind && ((prev.kind !== "read" && prev.kind !== "edit") || (prev.file ?? prev.summary) === (other.file ?? other.summary))
}

const isBodyItem = (i: ThreadItem) => i.type !== "result" && i.type !== "changes"
const isCompactTurn = (opener: Extract<ThreadItem, { type: "user" }> | undefined, body: readonly ThreadItem[]) =>
  !!opener && isCompactCommand(opener.text) && body.some((i) => i.type === "compaction")
const rowsMessage = (tabId: string, prefixLen: number, offset: number, rows: ThreadRow[], fullTail = rows): CoreMessage => {
  const from = prefixLen + offset
  return from > 0 ? { type: "session.rows.patch", tabId, from, rows } : { type: "session.rows", tabId, rows: [...fullTail] }
}

function createGroup(first: Step): GroupAccumulator {
  const counts = new Map<StepKind, number>(), files = new Map<"read" | "edit", Set<string>>([["read", new Set()], ["edit", new Set()]])
  const group: GroupAccumulator = { id: `group:${first.id}`, steps: [first.id], counts, files, stepCount: 1 }
  addStepCounts(counts, files, first)
  return group
}

function pushStep(group: GroupAccumulator, step: Step, copySteps = false) {
  group.steps = copySteps ? [...group.steps, step.id] : (group.steps.push(step.id), group.steps)
  group.stepCount++
  addStepCounts(group.counts, group.files, step)
}

const kindFromCounts = (counts: ReadonlyMap<StepKind, number>): StepKind => (counts.size > 1 ? "other" : ([...counts.keys()][0] ?? "thought"))
const toGroupRow = (group: GroupAccumulator, live: boolean): ItemRow | StepGroup =>
  !live && group.stepCount === 1
    ? { type: "item", id: group.steps[0]! }
    : { type: "group", id: group.id, steps: group.steps, live, summary: summaryFromCounts(group.counts, group.files, group.stepCount), kind: kindFromCounts(group.counts) }

function appendBodyItem(tailRows: ThreadRow[], live: LiveTail, next: ThreadItem): { readonly fromIndex: number; readonly rows: ThreadRow[] } {
  if (isStep(next)) {
    if (live.lastGroup) {
      pushStep(live.lastGroup, next, true)
      const row = toGroupRow(live.lastGroup, true)
      tailRows[live.lastGroup.rowIndex] = row
      return { fromIndex: live.lastGroup.rowIndex, rows: [row] }
    }
    const rowIndex = tailRows.length, g: LiveGroup = { rowIndex, ...createGroup(next) }, row = toGroupRow(g, true)
    live.lastGroup = g
    tailRows.push(row)
    return { fromIndex: rowIndex, rows: [row] }
  }
  const rows: ThreadRow[] = []
  let fromIndex = tailRows.length
  if (live.lastGroup) {
    const prev = live.lastGroup, closedGroup = toGroupRow(prev, false)
    tailRows[prev.rowIndex] = closedGroup
    fromIndex = prev.rowIndex
    rows.push(closedGroup)
    live.lastGroup = undefined
  }
  const added = itemRow(next)
  tailRows.push(added)
  rows.push(added)
  return { fromIndex, rows }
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

function grouped(items: readonly ThreadItem[], live: boolean): { readonly rows: (ItemRow | StepGroup)[]; readonly lastGroup?: LiveGroup } {
  const out: (ItemRow | GroupAccumulator)[] = []
  for (const item of items) {
    const last = out.at(-1)
    if (!isStep(item)) out.push(itemRow(item))
    else if (last && !("type" in last)) pushStep(last, item)
    else out.push(createGroup(item))
  }
  let lastGroup: LiveGroup | undefined
  const rows = out.map((entry, idx) => {
    if ("type" in entry) return entry
    const rowLive = live && idx === out.length - 1
    if (rowLive) lastGroup = { rowIndex: idx, ...entry }
    return toGroupRow(entry, rowLive)
  })
  return { rows, lastGroup }
}

function pushOpenTurn(out: ThreadRow[], opener: Extract<ThreadItem, { type: "user" }> | undefined, turn: readonly ThreadItem[]): LiveTail | undefined {
  const summary = turn.filter((i) => i.type === "changes").map(itemRow), body = turn.filter(isBodyItem), id = opener?.id ?? body[0]?.id ?? "start"
  if (isCompactTurn(opener, body)) { out.pop(); out.push(...body.filter((i) => !isStep(i)).map(itemRow), ...summary); return undefined }
  out.push({ type: "working", id: `working:${id}`, ...(opener?.at ? { since: opener.at } : {}) })
  const startIdx = out.length, bodyRows = grouped(body, true)
  out.push(...bodyRows.rows, ...summary)
  if (summary.length) return undefined
  const lastGroup = bodyRows.lastGroup ? { ...bodyRows.lastGroup, rowIndex: startIdx + bodyRows.lastGroup.rowIndex } : undefined
  return { openerId: opener?.id, isCompact: !!opener && isCompactCommand(opener.text), bodyCount: body.length, ...(lastGroup ? { lastGroup } : {}) }
}

function buildOpenTurn(tailItems: readonly ThreadItem[]): { readonly rows: ThreadRow[]; readonly liveTail: LiveTail | undefined } {
  const out: ThreadRow[] = [], first = tailItems[0]
  let opener: Extract<ThreadItem, { type: "user" }> | undefined
  const rest = first && isBoundary(first) ? (opener = first.type === "user" ? first : undefined, out.push(itemRow(first)), tailItems.slice(1)) : tailItems
  return { rows: out, liveTail: pushOpenTurn(out, opener, rest.filter(shown)) }
}

export function threadRows(items: readonly ThreadItem[], busy: boolean): ThreadRow[] {
  const out: ThreadRow[] = []
  let opener: Extract<ThreadItem, { type: "user" }> | undefined, turn: ThreadItem[] = []
  const close = (finished: boolean) => {
    const activeTurn = turn
    turn = []
    if (!finished) { pushOpenTurn(out, opener, activeTurn); return }
    const result = activeTurn.find((i): i is Extract<ThreadItem, { type: "result" }> => i.type === "result")
    const summary = activeTurn.filter((i) => i.type === "changes").map(itemRow)
    const body = activeTurn.filter(isBodyItem), id = opener?.id ?? body[0]?.id ?? "start"
    if (isCompactTurn(opener, body)) { out.pop(); return out.push(...body.filter((i) => !isStep(i)).map(itemRow), ...summary) }
    let end = body.length
    while (end > 0 && (body[end - 1]!.type === "text" || body[end - 1]!.type === "visual" || body[end - 1]!.type === "compaction")) end--
    const answer = answerBefore(body), inView = (i: ThreadItem) => i === answer || staysOut(i), work = body.slice(0, end).filter((i) => !inView(i))
    if (work.length) out.push({ type: "fold", id: `fold:${id}`, rows: grouped(work, false).rows, ...(result ? { durationMs: result.durationMs } : {}), stopped: !!result?.stopped })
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
  // A first page holds only the newest items, so its rows come seeded from the whole thread.
  prepare(message: CoreMessage): CoreMessage { return message.type === "session.history" && message.rows === undefined ? { ...message, rows: this.seed(message.tabId, message.items).rows } : message }
  seedRows(tabId: string, items: readonly ThreadItem[]): ThreadRow[] { return this.seed(tabId, items).rows }

  after(message: CoreMessage): CoreMessage | undefined {
    if (message.type === "session.history") return message.rows !== undefined ? undefined : { type: "session.rows", tabId: message.tabId, rows: this.seed(message.tabId, message.items).rows }
    if (message.type !== "session.event") return undefined
    const { tabId, event } = message, thread = this.threads.get(tabId) ?? this.seed(tabId, []).thread
    if (event.kind === "item") {
      const idx = thread.indexById.get(event.item.id)
      if (idx === undefined) {
        if (thread.busy && !thread.prefixDirty && thread.liveTail && !isBoundary(event.item)) {
          const applied = this.appendLive(thread, event.item)
          if (applied.kind !== "fallback") {
            thread.indexById.set(event.item.id, thread.items.length); thread.items.push(event.item)
            return applied.kind === "noop" ? undefined : rowsMessage(tabId, thread.prefixRows.length, applied.fromIndex, applied.rows, thread.tailRows)
          }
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

  private appendLive(thread: TabState, next: ThreadItem): LiveAppend {
    const live = thread.liveTail!
    if (next.type === "changes" || (next.type === "compaction" && live.isCompact)) return { kind: "fallback" }
    if (!shown(next) || next.type === "result") return { kind: "noop" }
    if (live.openerId === undefined && live.bodyCount === 0) return { kind: "fallback" }
    live.bodyCount++
    const { fromIndex, rows } = appendBodyItem(thread.tailRows, live, next)
    return { kind: "patch", fromIndex, rows }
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
    const { rows: tailRows, liveTail } = thread.busy ? buildOpenTurn(tailItems) : { rows: threadRows(tailItems, false), liveTail: undefined }
    thread.tailRows = tailRows
    thread.liveTail = liveTail
    if (thread.prefixDirty) { thread.prefixDirty = false; return { type: "session.rows", tabId, rows: thread.prefixRows.length ? [...thread.prefixRows, ...tailRows] : [...tailRows] } }
    const nextSuffixRows = newlyClosed ? [...newlyClosed, ...tailRows] : tailRows
    let offset = 0
    while (offset < prevTailRows.length && offset < nextSuffixRows.length && sameRow(prevTailRows[offset]!, nextSuffixRows[offset]!)) offset++
    if (offset === prevTailRows.length && offset === nextSuffixRows.length) return undefined
    const rows = offset === 0 ? [...nextSuffixRows] : nextSuffixRows.slice(offset)
    return rowsMessage(tabId, prevPrefixLen, offset, rows)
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
