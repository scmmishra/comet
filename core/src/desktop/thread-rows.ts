import { isStep, type CoreMessage, type ItemRow, type Step, type StepGroup, type StepKind, type ThreadItem, type ThreadRow } from "@comet/protocol"

type Tool = Extract<Step, { type: "tool" }>

/** Which kinds a group summary names first, when it has more than it can name. */
const PRIORITY: StepKind[] = ["command", "edit", "read", "search", "web", "other"]
/** A group summary names this many kinds, and counts the rest as other actions. */
const NAMED_KINDS = 2

/** What a folded turn keeps in view: errors, warnings, compactions, visuals, and permission requests still waiting for the user. */
const staysOut = (item: ThreadItem) => item.type === "error" || (item.type === "notice" && item.warning) || item.type === "compaction" || item.type === "permission" || item.type === "visual"

/**
 * A short last reply keeps an earlier, longer answer in view, after T3 Code. A sign-off is short when it
 * has at most this many characters, no heading, code or table, and fewer than two list items.
 */
const SIGN_OFF_LENGTH = 260
/** An answer the sign-off keeps has at least this many characters, and this many times the sign-off's. */
const ANSWER_LENGTH = 180
const ANSWER_RATIO = 1.5
/** The sign-off keeps the answer only when at most this many tool calls ran between them. */
const TOOLS_BETWEEN = 4
const STRUCTURE = /^#{1,6}\s+\S|^```|^\|.+\|\s*$/m
const LIST_ITEM = /^\s*(?:[-*+]|\d+\.)\s+\S/gm

/** A message that only asks the agent to compact, such as `/compact` or `/compact keep the plan`. */
const COMPACT_COMMAND = /^\/compact(\s|$)/

/**
 * Requests show only while they wait, after T3 Code: an answered one leaves, and its tool call shows what
 * happened. Questions show in the composer, never in the thread.
 */
const shown = (item: ThreadItem) => !(item.type === "question" || (item.type === "permission" && item.answered))

const itemRow = (item: ThreadItem): ItemRow => ({ type: "item", id: item.id })

/**
 * The earlier answer a finished turn's short last reply keeps in view, if any: the turn's work in
 * `body`, which ends with that reply. Thoughts and short notes between them do not count, and only a few
 * tool calls may. T3 Code counts only its housekeeping tools. Comet counts any, since it has no such
 * tools, and an agent often runs a command such as a push after it answers. Anything else between them
 * means the sign-off is not what hid the answer.
 */
function answerBefore(body: readonly ThreadItem[]): ThreadItem | undefined {
  const last = body.at(-1)
  if (last?.type !== "text") return undefined
  const signOff = last.text.trim()
  if (signOff.length > SIGN_OFF_LENGTH || STRUCTURE.test(signOff) || (signOff.match(LIST_ITEM)?.length ?? 0) >= 2) return undefined
  let tools = 0
  for (let index = body.length - 2; index >= 0; index--) {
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

/** Items with each run of steps gathered into a group. Anything else, such as text or a request, ends a group. */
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

/**
 * The thread as rows, after T3 Code. A running turn opens with a "Working for" head, and shows its work
 * as groups, with the last one live. A finished turn folds everything before its answer into one row.
 * Its answer is the text and the visuals it ends with, and an earlier answer a short sign-off follows.
 * Errors, visuals and open permission requests stay out of the fold. A turn is finished once another
 * message or a handoff follows it, or once the tab stops working, so restored threads, which carry no live events, fold the same way.
 */
export function threadRows(items: readonly ThreadItem[], busy: boolean): ThreadRow[] {
  const out: ThreadRow[] = []
  let opener: Extract<ThreadItem, { type: "user" }> | undefined
  let turn: ThreadItem[] = []
  const close = (finished: boolean) => {
    const result = turn.find((item): item is Extract<ThreadItem, { type: "result" }> => item.type === "result")
    // The turn's file summary arrives after its result, and shows under the answer.
    const summary = turn.filter((item) => item.type === "changes").map(itemRow)
    const body = turn.filter((item) => item.type !== "result" && item.type !== "changes")
    const id = opener?.id ?? body[0]?.id ?? "start"
    turn = []
    // A /compact turn is the compaction itself, after T3 Code: its divider stands in for the message and the working head.
    if (opener && COMPACT_COMMAND.test(opener.text) && body.some((item) => item.type === "compaction")) {
      // The opener's row is the last one: a turn's rows are added only when it closes.
      out.pop()
      out.push(...body.filter((item) => !isStep(item)).map(itemRow), ...summary)
      return
    }
    if (!finished) {
      out.push({ type: "working", id: `working:${id}`, ...(opener?.at ? { since: opener.at } : {}) }, ...grouped(body, true), ...summary)
      return
    }
    // The answer may end with a visual, or with text after one. All of it stays in view.
    let end = body.length
    while (end > 0 && (body[end - 1]!.type === "text" || body[end - 1]!.type === "visual")) end--
    const answer = answerBefore(body)
    const inView = (item: ThreadItem) => item === answer || staysOut(item)
    const work = body.slice(0, end).filter((item) => !inView(item))
    if (work.length) out.push({ type: "fold", id: `fold:${id}`, rows: grouped(work, false), ...(result ? { durationMs: result.durationMs } : {}), stopped: !!result?.stopped })
    out.push(...body.slice(0, end).filter(inView).map(itemRow), ...body.slice(end).map(itemRow), ...summary)
  }
  for (const item of items.filter(shown)) {
    if (item.type === "user" || item.type === "handoff") {
      if (opener || turn.length) close(true)
      // A handoff ends the turns of the agent before it, and belongs to no turn.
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
  prefixKeys: string[]
  tailKeys: string[]
  prefixDirty: boolean
  prevTotalRows: number
}

function indexItems(items: readonly ThreadItem[]): Map<string, number> {
  const indexById = new Map<string, number>()
  for (let index = 0; index < items.length; index++) indexById.set(items[index]!.id, index)
  return indexById
}

/**
 * Keeps each tab's items and busy state as the core sends them, so it can lay their rows out incrementally.
 * Closed turns stay cached in `prefixRows`, `prepare()` embeds initial `rows` into `session.history`,
 * and `after()` emits tail suffix `session.rows.patch` updates (or full `session.rows` when index 0 changed).
 */
export class ThreadRows {
  private threads = new Map<string, TabState>()

  /** Attaches computed `rows` onto `session.history` and seeds per-tab prefix state before delivery. */
  prepare(message: CoreMessage): CoreMessage {
    if (message.type !== "session.history") return message
    const { rows } = this.seed(message.tabId, message.items)
    return { ...message, rows }
  }

  /** The rows update to send after `message`: `session.rows` if unprepared history or `from === 0`, `session.rows.patch` on tail diffs. */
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
          thread.prefixKeys = []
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
        thread.prefixKeys = []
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
    const prefixKeys = prefixRows.map((row) => JSON.stringify(row))
    const tailRows = threadRows(items.slice(tailStart), false)
    const tailKeys = tailRows.map((row) => JSON.stringify(row))
    const rows = prefixRows.length ? [...prefixRows, ...tailRows] : tailRows
    const thread: TabState = {
      items,
      indexById: indexItems(items),
      busy: false,
      tailStart,
      prefixRows,
      prefixKeys,
      tailKeys,
      prefixDirty: false,
      prevTotalRows: rows.length,
    }
    this.threads.set(tabId, thread)
    return { thread, rows }
  }

  private diff(tabId: string, thread: TabState): CoreMessage | undefined {
    const prevPrefixLen = thread.prefixKeys.length
    const prevTailKeys = thread.tailKeys
    let newlyClosed: ThreadRow[] | undefined
    let newlyClosedKeys: string[] | undefined

    const nextTail = lastBoundary(thread.items)
    if (nextTail > thread.tailStart) {
      newlyClosed = threadRows(thread.items.slice(thread.tailStart, nextTail), false)
      newlyClosedKeys = newlyClosed.map((row) => JSON.stringify(row))
      thread.prefixRows.push(...newlyClosed)
      thread.prefixKeys.push(...newlyClosedKeys)
      thread.tailStart = nextTail
    }

    const tailRows = threadRows(thread.items.slice(thread.tailStart), thread.busy)
    const nextTailKeys = tailRows.map((row) => JSON.stringify(row))
    thread.tailKeys = nextTailKeys

    // Rare path: an edit or removal touched a historical turn before `tailStart`, so rebuild full rows.
    if (thread.prefixDirty) {
      thread.prefixDirty = false
      const rows = thread.prefixRows.length ? [...thread.prefixRows, ...tailRows] : tailRows
      thread.prevTotalRows = rows.length
      return { type: "session.rows", tabId, rows }
    }

    // Fast path: `prefixRows[0..prevPrefixLen)` is unchanged, so diff only from `prevPrefixLen` onward.
    const nextSuffixRows = newlyClosed ? [...newlyClosed, ...tailRows] : tailRows
    const nextSuffixKeys = newlyClosedKeys ? [...newlyClosedKeys, ...nextTailKeys] : nextTailKeys

    let offset = 0
    while (offset < prevTailKeys.length && offset < nextSuffixKeys.length && prevTailKeys[offset] === nextSuffixKeys[offset]) {
      offset++
    }
    if (offset === prevTailKeys.length && offset === nextSuffixKeys.length) return undefined

    const from = prevPrefixLen + offset
    const patchRows = offset === 0 ? nextSuffixRows : nextSuffixRows.slice(offset)
    thread.prevTotalRows = thread.prefixRows.length + tailRows.length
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

/**
 * A group of steps in one line, after T3 Code: "Read 3 files and ran 2 commands". Files read or changed
 * count once each. Thoughts are not counted. It names the two kinds that matter most, in the order they
 * came, and counts the rest as other actions. A group of thoughts alone reads "Thought".
 */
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
