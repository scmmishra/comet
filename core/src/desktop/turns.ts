import { REVIEW_SCOPES, type ChangedFile, type FileChange, type ReviewScope, type ThreadItem } from "@comet/protocol"
import { resultMessage } from "../engine/turn-items"
import { branchBase, capture, captureWithin, changesSinceWithRev, checkpointChanges, checkpointSummary, headTree, releaseCheckpoints, type ChangesWithRev } from "../engine/git/checkpoints"
import { errorMessage } from "../platform/errors"
import type { Handlers, Send } from "../platform/handlers"
import { currentBranch } from "../engine/git/space"
import { checkoutRoot } from "../engine/git/worktrees"
import { realPath, type TabThread } from "./state"
import type { Store } from "./store"

const reviewAborted = () => Object.assign(new Error("Review was aborted."), { name: "AbortError" })
const changesItem = (message: string, files: readonly ChangedFile[]): ThreadItem => ({ type: "changes", id: `changes:${message}`, files })

export class Turns {
  private readonly ends = new Map<string, Promise<void>>()
  private readonly moves = new Map<string, Promise<void>>()
  private readonly failures = new Map<string, { readonly why: string; readonly current: () => boolean }>()
  private releaseTimer?: ReturnType<typeof setTimeout>
  readonly handlers: Handlers<"review.get"> = {
    "review.get": async ({ tabId, scope, rev }, reply, signal) => {
      if (!REVIEW_SCOPES.includes(scope)) throw new Error(`Review has no scope called “${scope}”.`)
      const { dir, rev: nextRev, unchanged, files } = await this.reviewWithRev(tabId, scope, rev, signal)
      return reply({ type: "review", tabId, scope, dir, ...(nextRev !== undefined ? { rev: nextRev } : {}), ...(unchanged ? { unchanged: true } : {}), files })
    },
  }
  constructor(private readonly store: Store, private readonly broadcast: Send, private readonly movingTo: (tabId: string) => string | undefined) {
    this.releaseTimer = setTimeout(() => { this.releaseTimer = undefined; void releaseCheckpoints(this.store.loopStore.allCheckpoints()) }, 0)
    this.releaseTimer.unref()
  }

  stop() { clearTimeout(this.releaseTimer); this.releaseTimer = undefined }
  forget(tabId: string) { this.ends.delete(tabId); this.moves.delete(tabId); this.failures.delete(tabId) }
  checkpointBefore(tabId: string, messageId: string) { const id = this.store.threadIdOf(tabId); return id ? this.store.loopStore.getTurnCheckpointById(id, messageId) : undefined }
  end(tabId: string, message: string, current: () => boolean, resultId?: string) {
    const moved = Promise.withResolvers<void>(), last = this.moves.get(tabId)
    const p = this.finish(tabId, message, current, { last, moved: moved.resolve }, resultId)
    this.ends.set(tabId, p); this.moves.set(tabId, moved.promise)
    void p.finally(() => {
      moved.resolve()
      if (this.ends.get(tabId) === p) this.ends.delete(tabId)
      if (this.moves.get(tabId) === moved.promise) this.moves.delete(tabId)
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
  /** A Git failure, such as a diff too large to read, reaches the user and never reads as no changes. */
  async review(tabId: string, scope: ReviewScope): Promise<FileChange[]> { return (await this.reviewWithRev(tabId, scope)).files }
  // Until a thread moves, its agent already works in the folder it moves to. The turns behind it ran in the folder it leaves.
  reviewFolder(tabId: string, scope: ReviewScope): string {
    const project = this.store.projectOf(tabId)
    return scope === "git" || scope === "branch" ? (this.movingTo(tabId) ?? project) : project
  }
  begin(tabId: string): Promise<void> | undefined {
    if (this.store.threadRow(tabId)?.threadStart) return undefined
    const still = this.store.watch(tabId)
    return captureWithin(this.store.projectOf(tabId), 5_000).then((threadStart) => { if (threadStart && still()) this.store.updateThread(tabId, { threadStart }) })
  }
  // A turn can start before the last one's capture moves `turnTo`, and the store keeps the first checkpoint it gets.
  noteTurnStart(tabId: string, messageId: string) {
    const still = this.store.watch(tabId)
    const save = () => {
      const tab = still() ? this.store.findTab(tabId) : undefined, row = tab ? this.store.threadRow(tabId) : undefined, pre = row?.turnTo ?? row?.threadStart
      if (tab && pre) this.store.loopStore.saveTurnCheckpointById(this.store.ensureThreadId(tabId), tab.project, messageId, pre)
    }
    const moving = this.moves.get(tabId)
    if (moving) void moving.then(save)
    else save()
  }
  async recordBranch(tabId: string) {
    const tab = this.store.findTab(tabId), still = this.store.watch(tabId), branch = tab && (await currentBranch(tab.project))
    if (branch && still() && branch !== this.store.threadRow(tabId)?.branch) this.store.updateThread(tabId, { branch })
  }
  async startIn(project: string): Promise<Pick<TabThread, "threadStart" | "turnFrom" | "turnTo" | "branch">> {
    const [threadStart, branch] = await Promise.all([capture(project).catch(() => undefined), currentBranch(project).catch(() => undefined)])
    return { threadStart, turnFrom: undefined, turnTo: threadStart, branch }
  }

  // Turn ends can overlap, so each moves `turnTo` only after the one before it has.
  private async finish(tabId: string, message: string, current: () => boolean, move: { readonly last?: Promise<void>; readonly moved: () => void }, resultId?: string) {
    const tab = this.store.findTab(tabId); if (!tab) return
    const still = this.store.watch(tabId)
    const to = await capture(tab.project).catch((error) => {
      if (!current()) return undefined
      const detail = errorMessage(error), turnTo = this.store.threadRow(tabId)?.turnTo
      this.broadcast({ type: "error", message: `Comet could not record what the turn in “${tab.title}” changed`, detail })
      this.failures.set(tabId, { why: detail, current: () => still() && this.store.threadRow(tabId)?.turnTo === turnTo })
      return undefined
    })
    await move.last
    if (!to || !current()) return
    this.failures.delete(tabId)
    const row = this.store.threadRow(tabId), from = row?.turnTo ?? row?.threadStart
    this.store.updateThread(tabId, { turnTo: to, ...(from ? { turnFrom: from } : { threadStart: to }) })
    move.moved()
    await this.recordBranch(tabId)
    const id = this.store.threadIdOf(tabId)
    if (id && from) this.store.loopStore.saveTurnCheckpointById(id, tab.project, message, from, to)
    if (!from) return
    const files = await checkpointSummary(tab.project, from, to).catch(() => [])
    if (!files.length || !current()) return
    const resolvedId = this.store.threadIdOf(tabId)
    if (resolvedId) this.store.loopStore.saveTurnChangesById(resolvedId, tab.project, message, files, Date.now(), resultId)
    this.broadcast({ type: "session.event", tabId, event: { kind: "item", item: changesItem(message, files) } })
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

  async reviewWithRev(tabId: string, scope: ReviewScope, knownRev?: string, signal?: AbortSignal): Promise<ChangesWithRev & { readonly dir: string }> {
    if (signal?.aborted) throw reviewAborted()
    const project = this.reviewFolder(tabId, scope), dir = checkoutRoot(project) ?? project
    const read = <T>(p: Promise<T>) => p.catch((e) => { if (signal?.aborted) throw e; throw new Error(`Review could not read the changes. ${errorMessage(e)}`) })
    if (scope === "thread" || scope === "turn") {
      await this.ends.get(tabId)
      if (signal?.aborted) throw reviewAborted()
      const failure = this.failures.get(tabId)
      if (failure?.current()) throw new Error(`Review could not read the changes. ${failure.why}`)
      const row = this.store.threadRow(tabId), from = scope === "thread" ? row?.threadStart : row?.turnFrom, to = row?.turnTo
      const rev = from && to ? `${from}:${to}` : "empty"
      if (knownRev && knownRev === rev) return { dir, rev, unchanged: true, files: [] }
      return { dir, rev, unchanged: false, files: from && to ? await read(checkpointChanges(project, from, to, signal)) : [] }
    }
    return { dir, ...(await read(changesSinceWithRev(project, scope === "git" ? headTree : branchBase, knownRev, signal))) }
  }
}
