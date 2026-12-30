import { REVIEW_SCOPES, type ChangedFile, type ReviewScope, type ThreadItem } from "@comet/protocol"
import { resultMessage } from "../engine/turn-items"
import { branchBase, capture, captureWithin, changesSinceWithRev, checkpointChanges, checkpointSummary, headTree, lateCheckpoint, releaseCheckpoints, type ChangesWithRev } from "../engine/git/checkpoints"
import { checkoutRoot, realPath } from "../platform/checkouts"
import { errorMessage } from "../platform/errors"
import type { Handlers, Send } from "../platform/handlers"
import { currentBranch } from "../engine/git/space"
import type { TabThread } from "./state"
import type { Store } from "./store"

const reviewAborted = () => Object.assign(new Error("Review was aborted."), { name: "AbortError" })
const changesItem = (message: string, files: readonly ChangedFile[]): ThreadItem => ({ type: "changes", id: `changes:${message}`, files })
// Until a thread moves, its agent already works in the folder it moves to. The turns behind it ran in the folder it leaves.
export const reviewFolderFor = (project: string, movingTo: string | undefined, scope: ReviewScope) => (scope === "git" || scope === "branch" ? (movingTo ?? project) : project)

/** An ended turn whose checkpoint has yet to move `turnTo`. `late` is the checkpoint it waits for, in a thread with no start. */
interface Move { readonly last?: Promise<void>; readonly done: Promise<void>; readonly moved: () => void; readonly late?: Promise<unknown>; overtaken: boolean }

export class Turns {
  // Each by thread id. A turn is recorded in its session's folder, since a tab in another folder may show the thread.
  private readonly ends = new Map<string, Promise<void>>()
  private readonly moves = new Map<string, Move>()
  private readonly failures = new Map<string, { readonly why: string; readonly current: () => boolean }>()
  private releaseTimer?: ReturnType<typeof setTimeout>
  readonly handlers: Handlers<"review.get"> = {
    "review.get": async ({ tabId, scope, rev }, reply, signal) => {
      if (!REVIEW_SCOPES.includes(scope)) throw new Error(`Review has no scope called “${scope}”.`)
      const { dir, rev: nextRev, unchanged, files } = await this.reviewFor(this.store.threadIdOf(tabId) ?? "", this.store.projectOf(tabId), this.movingTo(tabId), scope, rev, signal)
      return reply({ type: "review", tabId, scope, dir, ...(nextRev !== undefined ? { rev: nextRev } : {}), ...(unchanged ? { unchanged: true } : {}), files })
    },
  }
  constructor(private readonly store: Store, private readonly broadcast: Send, private readonly movingTo: (tabId: string) => string | undefined) {
    this.releaseTimer = setTimeout(() => { this.releaseTimer = undefined; void releaseCheckpoints(this.store.loopStore.allCheckpoints()) }, 0)
    this.releaseTimer.unref()
  }

  stop() { clearTimeout(this.releaseTimer); this.releaseTimer = undefined }
  checkpointBefore(tabId: string, messageId: string) { const id = this.store.threadIdOf(tabId); return id ? this.store.loopStore.getTurnCheckpointById(id, messageId) : undefined }
  end(threadId: string, project: string, message: string, current: () => boolean, resultId?: string) {
    const { promise: done, resolve: moved } = Promise.withResolvers<void>(), late = this.store.loopStore.getThreadById(threadId)?.threadStart ? undefined : lateCheckpoint(project)
    const move: Move = { last: this.moves.get(threadId)?.done, done, moved, late, overtaken: false }
    const p = this.finish(threadId, project, message, current, move, resultId)
    this.ends.set(threadId, p); this.moves.set(threadId, move)
    void p.finally(() => {
      moved()
      if (this.ends.get(threadId) === p) this.ends.delete(threadId)
      if (this.moves.get(threadId) === move) this.moves.delete(threadId)
    }).catch(() => undefined)
    return p
  }
  // A core that stops when idle waits for each ended turn's Git capture, so the turn's changes are saved.
  async whenSettled(timeoutMs = 10_000): Promise<void> {
    if (this.ends.size === 0) return
    const deadline = Date.now() + timeoutMs
    while (this.ends.size > 0) {
      const left = deadline - Date.now()
      if (left <= 0) return
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([Promise.allSettled([...this.ends.values()]), new Promise<void>((resolve) => { timer = setTimeout(resolve, left) })])
      } finally {
        clearTimeout(timer)
      }
    }
  }
  begin(tabId: string): Promise<void> | undefined {
    const threadId = this.store.threadIdOf(tabId)
    // A thread that waited in vain does not wait again while its ended turn is recorded.
    if (this.store.threadRow(tabId)?.threadStart || (threadId && this.moves.get(threadId)?.late)) return undefined
    const still = this.store.watch(tabId)
    return captureWithin(this.store.projectOf(tabId), 5_000).then((threadStart) => { if (threadStart && still()) this.store.updateThread(tabId, { threadStart }) })
  }
  // A turn can start before the last one's capture moves `turnTo`, and the store keeps the first checkpoint it gets.
  noteTurnStart(threadId: string, project: string, messageId: string) {
    const save = () => {
      const row = this.store.loopStore.getThreadById(threadId), pre = row?.turnTo ?? row?.threadStart
      if (pre) this.store.loopStore.saveTurnCheckpointById(threadId, project, messageId, pre)
    }
    const moving = this.moves.get(threadId)
    if (moving) { moving.overtaken = true; void moving.done.then(save) } else save()
  }
  async recordBranch(threadId: string, project: string, current: () => boolean) {
    const branch = await currentBranch(project)
    if (branch && current() && branch !== this.store.loopStore.getThreadById(threadId)?.branch) this.store.updateThreadFor(threadId, { branch })
  }
  async startIn(project: string): Promise<Pick<TabThread, "threadStart" | "turnFrom" | "turnTo" | "branch">> {
    const [threadStart, branch] = await Promise.all([capture(project).catch(() => undefined), currentBranch(project).catch(() => undefined)])
    return { threadStart, turnFrom: undefined, turnTo: threadStart, branch }
  }

  // Turn ends can overlap, so each moves `turnTo` only after the one before it has.
  private async finish(threadId: string, project: string, message: string, current: () => boolean, move: Move, resultId?: string) {
    const title = this.store.primaryTab(threadId)?.title, ls = this.store.loopStore, row = () => ls.getThreadById(threadId)
    if (move.late) {
      // Git reads the same files for both, so side by side both may run out of time.
      await move.late
      if (move.overtaken || !current()) return
    }
    const to = await capture(project).catch((error) => {
      if (!current()) return undefined
      const detail = errorMessage(error), turnTo = row()?.turnTo
      this.broadcast({ type: "error", message: `Comet could not record what the turn in “${title}” changed`, detail })
      this.failures.set(threadId, { why: detail, current: () => row()?.turnTo === turnTo })
      return undefined
    })
    await move.last
    if (!to || !current()) return
    this.failures.delete(threadId)
    const from = row()?.turnTo ?? row()?.threadStart
    // The next turn may have changed files by now, so they are no start for it.
    if (!from && move.overtaken) return
    this.store.updateThreadFor(threadId, { turnTo: to, ...(from ? { turnFrom: from } : { threadStart: to }) })
    move.moved()
    await this.recordBranch(threadId, project, current)
    if (!from) return
    ls.saveTurnCheckpointById(threadId, project, message, from, to)
    const files = await checkpointSummary(project, from, to).catch(() => [])
    if (!files.length || !current()) return
    ls.saveTurnChangesById(threadId, project, message, files, Date.now(), resultId)
    for (const { id } of this.store.tabsShowing(threadId)) this.broadcast({ type: "session.event", tabId: id, event: { kind: "item", item: changesItem(message, files) } })
  }

  changedByOthers(tabId: string, messages: readonly string[], since: number, wholeCheckout = false): string[] {
    const project = this.store.projectOf(tabId), threadId = this.store.threadIdOf(tabId)
    const own = threadId ? this.store.loopStore.getTurnChangesById(threadId).byMessage : {}
    const ours = new Set(messages.flatMap((m) => (own[m] ?? []).map((f) => f.path))), folders = new Set<string>()
    for (const dir of [project, checkoutRoot(project), ...this.store.threadsIn(project).map((t) => t.project)]) if (dir) { folders.add(dir); folders.add(realPath(dir)) }
    return this.store.loopStore.changedByOthers([...folders], threadId, since, wholeCheckout ? undefined : ours, threadId ? undefined : new Set(messages))
  }

  withSummaries(threadId: string | undefined, items: readonly ThreadItem[]): ThreadItem[] {
    const sql = threadId ? this.store.loopStore.getTurnChangesById(threadId) : undefined
    return items.flatMap((item) => {
      if (item.type !== "result") return [item]
      const byResult = sql?.byResult[item.id]
      if (byResult) return [item, changesItem(byResult.messageId, byResult.files)]
      const msg = resultMessage(item.id), files = sql?.byMessage[msg]
      return files ? [item, changesItem(msg, files)] : [item]
    })
  }

  /** A Git failure, such as a diff too large to read, reaches the user and never reads as no changes. */
  async reviewFor(threadId: string, project: string, movingTo: string | undefined, scope: ReviewScope, knownRev?: string, signal?: AbortSignal): Promise<ChangesWithRev & { readonly dir: string }> {
    if (signal?.aborted) throw reviewAborted()
    const folder = reviewFolderFor(project, movingTo, scope), dir = checkoutRoot(folder) ?? folder
    const read = <T>(p: Promise<T>) => p.catch((e) => { if (signal?.aborted) throw e; throw new Error(`Review could not read the changes. ${errorMessage(e)}`) })
    if (scope === "thread" || scope === "turn") {
      await this.ends.get(threadId)
      if (signal?.aborted) throw reviewAborted()
      const failure = this.failures.get(threadId)
      if (failure?.current()) throw new Error(`Review could not read the changes. ${failure.why}`)
      const row = this.store.loopStore.getThreadById(threadId), from = scope === "thread" ? row?.threadStart : row?.turnFrom, to = row?.turnTo
      const rev = from && to ? `${from}:${to}` : "empty"
      if (knownRev && knownRev === rev) return { dir, rev, unchanged: true, files: [] }
      return { dir, rev, unchanged: false, files: from && to ? await read(checkpointChanges(folder, from, to, signal)) : [] }
    }
    return { dir, ...(await read(changesSinceWithRev(folder, scope === "git" ? headTree : branchBase, knownRev, signal))) }
  }
}
