import { isCompactCommand, isStep, type CoreMessage, type ItemRow, type Step, type StepGroup, type StepKind, type ThreadItem, type ThreadRow } from "@comet/protocol"

type Tool = Extract<Step, { type: "tool" }>
interface TabState { items: ThreadItem[]; indexById: Map<string, number>; busy: boolean; tailStart: number; prefixRows: ThreadRow[]; tailKeys: string[]; prefixDirty: boolean }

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
const rowKeys = (rows: readonly ThreadRow[]) => rows.map((r) => JSON.stringify(r))
const indexItems = (items: readonly ThreadItem[]) => new Map(items.map((item, i) => [item.id, i]))
const lastBoundary = (items: readonly ThreadItem[]) => { for (let i = items.length - 1; i >= 0; i--) if (isBoundary(items[i]!)) return i; return 0 }
const resetPrefix = (t: TabState) => { t.tailStart = 0; t.prefixRows = []; t.prefixDirty = true }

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
      if (idx === undefined) { thread.indexById.set(event.item.id, thread.items.length); thread.items.push(event.item) }
      else { if (idx < thread.tailStart || (idx === thread.tailStart && !isBoundary(event.item))) resetPrefix(thread); thread.items[idx] = event.item }
    } else if (event.kind === "items.remove") {
      const minIdx = event.ids.reduce((min, id) => Math.min(min, thread.indexById.get(id) ?? Infinity), Infinity)
      if (minIdx === Infinity) return undefined
      if (minIdx <= thread.tailStart) resetPrefix(thread)
      const ids = new Set(event.ids)
      thread.items = thread.items.filter((i) => !ids.has(i.id))
      thread.indexById = indexItems(thread.items)
    } else if (event.kind === "status") thread.busy = event.busy
    else return undefined
    return this.diff(tabId, thread)
  }

  private seed(tabId: string, source: readonly ThreadItem[]) {
    const items = [...source], tailStart = lastBoundary(items)
    const prefixRows = tailStart > 0 ? threadRows(items.slice(0, tailStart), false) : []
    const tailRows = threadRows(items.slice(tailStart), false)
    const thread: TabState = { items, indexById: indexItems(items), busy: false, tailStart, prefixRows, tailKeys: rowKeys(tailRows), prefixDirty: false }
    this.threads.set(tabId, thread)
    return { thread, rows: prefixRows.length ? [...prefixRows, ...tailRows] : tailRows }
  }

  private diff(tabId: string, thread: TabState): CoreMessage | undefined {
    const prevPrefixLen = thread.prefixRows.length, prevTailKeys = thread.tailKeys, nextTail = lastBoundary(thread.items)
    let newlyClosed: ThreadRow[] | undefined
    if (nextTail > thread.tailStart) {
      newlyClosed = threadRows(thread.items.slice(thread.tailStart, nextTail), false)
      thread.prefixRows.push(...newlyClosed); thread.tailStart = nextTail
    }
    const tailRows = threadRows(thread.items.slice(thread.tailStart), thread.busy), nextTailKeys = rowKeys(tailRows)
    thread.tailKeys = nextTailKeys
    if (thread.prefixDirty) { thread.prefixDirty = false; return { type: "session.rows", tabId, rows: thread.prefixRows.length ? [...thread.prefixRows, ...tailRows] : tailRows } }
    const nextSuffixRows = newlyClosed ? [...newlyClosed, ...tailRows] : tailRows
    const nextSuffixKeys = newlyClosed ? [...rowKeys(newlyClosed), ...nextTailKeys] : nextTailKeys
    let offset = 0
    while (offset < prevTailKeys.length && offset < nextSuffixKeys.length && prevTailKeys[offset] === nextSuffixKeys[offset]) offset++
    if (offset === prevTailKeys.length && offset === nextSuffixKeys.length) return undefined
    const from = prevPrefixLen + offset, rows = offset === 0 ? nextSuffixRows : nextSuffixRows.slice(offset)
    return from > 0 ? { type: "session.rows.patch", tabId, from, rows } : { type: "session.rows", tabId, rows }
  }
}

function groupSummary(steps: readonly Step[]): string {
  const byKind = new Map<StepKind, Tool[]>()
  for (const s of steps) if (s.type === "tool") { const g = byKind.get(s.kind); if (g) g.push(s); else byKind.set(s.kind, [s]) }
  if (!byKind.size) return steps.length > 1 ? `Thought (×${steps.length})` : "Thought"
  const named = new Set([...byKind.keys()].sort((a, b) => PRIORITY.indexOf(a) - PRIORITY.indexOf(b)).slice(0, 2))
  const parts: string[] = []; let others = 0
  for (const [kind, found] of byKind) {
    if (!named.has(kind)) { others += found.length; continue }
    const count = kind === "read" || kind === "edit" ? new Set(found.map((t) => t.file ?? t.summary)).size : found.length
    const [one, many] = PHRASES[kind] ?? PHRASES.other!
    parts.push(count === 1 ? one : many.replace("N", String(count)))
  }
  if (others) parts.push(others === 1 ? "performed 1 other action" : `performed ${others} other actions`)
  const joined = parts.length < 3 ? parts.join(" and ") : `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`
  return joined.charAt(0).toUpperCase() + joined.slice(1)
}
