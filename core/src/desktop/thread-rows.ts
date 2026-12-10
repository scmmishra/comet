import { isCompactCommand, isStep, type CoreMessage, type ItemRow, type Step, type StepGroup, type StepKind, type ThreadItem, type ThreadRow } from "@comet/protocol"

type Tool = Extract<Step, { type: "tool" }>

const PRIORITY: StepKind[] = ["command", "edit", "read", "search", "web", "other"]
const NAMED_KINDS = 2

const staysOut = (item: ThreadItem) => item.type === "error" || (item.type === "notice" && item.warning) || item.type === "compaction" || item.type === "permission" || item.type === "visual"

const SIGN_OFF_LENGTH = 260
const ANSWER_LENGTH = 180
const ANSWER_RATIO = 1.5
const TOOLS_BETWEEN = 4
const STRUCTURE = /^#{1,6}\s+\S|^```|^\|.+\|\s*$/m
const LIST_ITEM = /^\s*(?:[-*+]|\d+\.)\s+\S/gm

const shown = (item: ThreadItem) => !(item.type === "question" || (item.type === "permission" && item.answered))

const itemRow = (item: ThreadItem): ItemRow => ({ type: "item", id: item.id })

function answerBefore(body: readonly ThreadItem[]): ThreadItem | undefined {
  let lastIndex = body.length - 1
  while (lastIndex >= 0 && body[lastIndex]!.type === "compaction") lastIndex--
  const last = body[lastIndex]
  if (last?.type !== "text") return undefined
  const signOff = last.text.trim()
  if (signOff.length > SIGN_OFF_LENGTH || STRUCTURE.test(signOff) || (signOff.match(LIST_ITEM)?.length ?? 0) >= 2) return undefined
  let tools = 0
  for (let index = lastIndex - 1; index >= 0; index--) {
    const item = body[index]!
    if (item.type === "thinking") continue
    if (item.type === "tool" && ++tools <= TOOLS_BETWEEN) continue
    if (item.type !== "text") return undefined
    const text = item.text.trim()
    if (text.length < ANSWER_LENGTH) continue
    return text.length >= signOff.length * ANSWER_RATIO ? item : undefined
  }
  return undefined
}

function grouped(items: readonly ThreadItem[], live: boolean): (ItemRow | StepGroup)[] {
  const out: (ItemRow | Step[])[] = []
  for (const item of items) {
    const last = out.at(-1)
    if (!isStep(item)) out.push(itemRow(item))
    else if (Array.isArray(last)) last.push(item)
    else out.push([item])
  }
  return out.map((row, index) =>
    Array.isArray(row) ? { type: "group", id: `group:${row[0]!.id}`, steps: row.map((step) => step.id), live: live && index === out.length - 1, summary: groupSummary(row) } : row,
  )
}

export function threadRows(items: readonly ThreadItem[], busy: boolean): ThreadRow[] {
  const out: ThreadRow[] = []
  let opener: Extract<ThreadItem, { type: "user" }> | undefined
  let turn: ThreadItem[] = []
  const close = (finished: boolean) => {
    const result = turn.find((item): item is Extract<ThreadItem, { type: "result" }> => item.type === "result")
    const summary = turn.filter((item) => item.type === "changes").map(itemRow)
    const body = turn.filter((item) => item.type !== "result" && item.type !== "changes")
    const id = opener?.id ?? body[0]?.id ?? "start"
    turn = []
    if (opener && isCompactCommand(opener.text) && body.some((item) => item.type === "compaction")) {
      out.pop()
      out.push(...body.filter((item) => !isStep(item)).map(itemRow), ...summary)
      return
    }
    if (!finished) {
      out.push({ type: "working", id: `working:${id}`, ...(opener?.at ? { since: opener.at } : {}) }, ...grouped(body, true), ...summary)
      return
    }
    let end = body.length
    while (end > 0 && (body[end - 1]!.type === "text" || body[end - 1]!.type === "visual" || body[end - 1]!.type === "compaction")) end--
    const answer = answerBefore(body)
    const inView = (item: ThreadItem) => item === answer || staysOut(item)
    const work = body.slice(0, end).filter((item) => !inView(item))
    if (work.length) out.push({ type: "fold", id: `fold:${id}`, rows: grouped(work, false), ...(result ? { durationMs: result.durationMs } : {}), stopped: !!result?.stopped })
    out.push(...body.slice(0, end).filter(inView).map(itemRow), ...body.slice(end).map(itemRow), ...summary)
  }
  for (const item of items.filter(shown)) {
    if (item.type === "user" || item.type === "handoff") {
      if (opener || turn.length) close(true)
      opener = item.type === "user" ? item : undefined
      out.push(itemRow(item))
    } else turn.push(item)
  }
  if (busy || turn.length) close(!busy)
  return out
}

const isBoundary = (item: ThreadItem) => item.type === "user" || item.type === "handoff"

function lastBoundary(items: readonly ThreadItem[]): number {
  for (let index = items.length - 1; index >= 0; index--) {
    if (isBoundary(items[index]!)) return index
  }
  return 0
}

interface TabState {
  items: ThreadItem[]
  indexById: Map<string, number>
  busy: boolean
  tailStart: number
  prefixRows: ThreadRow[]
  tailKeys: string[]
  prefixDirty: boolean
}

function indexItems(items: readonly ThreadItem[]): Map<string, number> {
  const indexById = new Map<string, number>()
  for (let index = 0; index < items.length; index++) indexById.set(items[index]!.id, index)
  return indexById
}

export class ThreadRows {
  private threads = new Map<string, TabState>()

  prepare(message: CoreMessage): CoreMessage {
    if (message.type !== "session.history") return message
    const { rows } = this.seed(message.tabId, message.items)
    return { ...message, rows }
  }

  after(message: CoreMessage): CoreMessage | undefined {
    if (message.type === "session.history") {
      if (message.rows !== undefined) return undefined
      const { rows } = this.seed(message.tabId, message.items)
      return { type: "session.rows", tabId: message.tabId, rows }
    }
    if (message.type !== "session.event") return undefined
    const { tabId, event } = message
    const thread = this.threads.get(tabId) ?? this.seed(tabId, []).thread
    if (event.kind === "item") {
      const index = thread.indexById.get(event.item.id)
      if (index === undefined) {
        thread.indexById.set(event.item.id, thread.items.length)
        thread.items.push(event.item)
      } else {
        if (index < thread.tailStart || (index === thread.tailStart && !isBoundary(event.item))) {
          thread.tailStart = 0
          thread.prefixRows = []
          thread.prefixDirty = true
        }
        thread.items[index] = event.item
      }
    } else if (event.kind === "items.remove") {
      let minIndex = Infinity
      for (const id of event.ids) {
        const index = thread.indexById.get(id)
        if (index !== undefined && index < minIndex) minIndex = index
      }
      if (minIndex === Infinity) return undefined
      if (minIndex <= thread.tailStart) {
        thread.tailStart = 0
        thread.prefixRows = []
        thread.prefixDirty = true
      }
      const ids = new Set(event.ids)
      thread.items = thread.items.filter((item) => !ids.has(item.id))
      thread.indexById = indexItems(thread.items)
    } else if (event.kind === "status") {
      thread.busy = event.busy
    } else {
      return undefined
    }
    return this.diff(tabId, thread)
  }

  forget(tabId: string) {
    this.threads.delete(tabId)
  }

  private seed(tabId: string, source: readonly ThreadItem[]) {
    const items = [...source]
    const tailStart = lastBoundary(items)
    const prefixRows = tailStart > 0 ? threadRows(items.slice(0, tailStart), false) : []
    const tailRows = threadRows(items.slice(tailStart), false)
    const tailKeys = tailRows.map((row) => JSON.stringify(row))
    const rows = prefixRows.length ? [...prefixRows, ...tailRows] : tailRows
    const thread: TabState = {
      items,
      indexById: indexItems(items),
      busy: false,
      tailStart,
      prefixRows,
      tailKeys,
      prefixDirty: false,
    }
    this.threads.set(tabId, thread)
    return { thread, rows }
  }

  private diff(tabId: string, thread: TabState): CoreMessage | undefined {
    const prevPrefixLen = thread.prefixRows.length
    const prevTailKeys = thread.tailKeys
    let newlyClosed: ThreadRow[] | undefined
    let newlyClosedKeys: string[] | undefined

    const nextTail = lastBoundary(thread.items)
    if (nextTail > thread.tailStart) {
      newlyClosed = threadRows(thread.items.slice(thread.tailStart, nextTail), false)
      newlyClosedKeys = newlyClosed.map((row) => JSON.stringify(row))
      thread.prefixRows.push(...newlyClosed)
      thread.tailStart = nextTail
    }

    const tailRows = threadRows(thread.items.slice(thread.tailStart), thread.busy)
    const nextTailKeys = tailRows.map((row) => JSON.stringify(row))
    thread.tailKeys = nextTailKeys

    if (thread.prefixDirty) {
      thread.prefixDirty = false
      const rows = thread.prefixRows.length ? [...thread.prefixRows, ...tailRows] : tailRows
      return { type: "session.rows", tabId, rows }
    }

    const nextSuffixRows = newlyClosed ? [...newlyClosed, ...tailRows] : tailRows
    const nextSuffixKeys = newlyClosedKeys ? [...newlyClosedKeys, ...nextTailKeys] : nextTailKeys

    let offset = 0
    while (offset < prevTailKeys.length && offset < nextSuffixKeys.length && prevTailKeys[offset] === nextSuffixKeys[offset]) {
      offset++
    }
    if (offset === prevTailKeys.length && offset === nextSuffixKeys.length) return undefined

    const from = prevPrefixLen + offset
    const patchRows = offset === 0 ? nextSuffixRows : nextSuffixRows.slice(offset)
    return from > 0 ? { type: "session.rows.patch", tabId, from, rows: patchRows } : { type: "session.rows", tabId, rows: patchRows }
  }
}

const phrase = (kind: StepKind, count: number): string => {
  const n = (one: string, many: string) => (count === 1 ? one : many.replace("N", String(count)))
  switch (kind) {
    case "command":
      return n("ran a command", "ran N commands")
    case "edit":
      return n("changed a file", "changed N files")
    case "read":
      return n("read a file", "read N files")
    case "search":
      return n("searched code once", "searched code N times")
    case "web":
      return n("searched the web once", "searched the web N times")
    default:
      return n("used a tool", "used N tools")
  }
}

function groupSummary(steps: readonly Step[]): string {
  const byKind = new Map<StepKind, Tool[]>()
  let hasTool = false
  for (const step of steps) {
    if (step.type !== "tool") continue
    hasTool = true
    const group = byKind.get(step.kind)
    if (group) group.push(step)
    else byKind.set(step.kind, [step])
  }
  if (!hasTool) return steps.length > 1 ? `Thought (×${steps.length})` : "Thought"
  const count = (kind: StepKind, found: Tool[]) => {
    if (kind !== "read" && kind !== "edit") return found.length
    const seen = new Set<string>()
    for (const tool of found) seen.add(tool.file ?? tool.summary)
    return seen.size
  }
  const named = new Set([...byKind.keys()].sort((a, b) => PRIORITY.indexOf(a) - PRIORITY.indexOf(b)).slice(0, NAMED_KINDS))
  const parts: string[] = []
  let others = 0
  for (const [kind, found] of byKind) {
    if (named.has(kind)) parts.push(phrase(kind, count(kind, found)))
    else others += found.length
  }
  if (others) parts.push(others === 1 ? "performed 1 other action" : `performed ${others} other actions`)
  const joined = parts.length < 3 ? parts.join(" and ") : `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`
  return joined.charAt(0).toUpperCase() + joined.slice(1)
}
