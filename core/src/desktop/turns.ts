import { REVIEW_SCOPES, type ChangedFile, type FileChange, type ReviewScope, type ThreadItem } from "@comet/protocol"
import { realpathSync } from "node:fs"
import type { LoopStore } from "../engine/store"
import { resultMessage } from "../engine/turn-items"
import { branchBase, capture, captureWithin, changesSinceWithRev, checkpointChanges, checkpointSummary, headTree, releaseCheckpoints, type ChangesWithRev } from "../engine/git/checkpoints"
import { errorMessage } from "../platform/errors"
import type { Handlers, Send } from "../platform/handlers"
import { currentBranch } from "../engine/git/space"
import { checkoutRoot } from "../engine/git/worktrees"
import type { TabThread } from "./state"
import type { Store } from "./store"

const reviewAborted = () => Object.assign(new Error("Review was aborted."), { name: "AbortError" })

const BASELINE_WAIT_MS = 5_000

export class Turns {
  private readonly ends = new Map<string, Promise<void>>()

  private readonly failures = new Map<string, { readonly why: string; readonly current: () => boolean }>()

  readonly handlers: Handlers<"review.get"> = {
    "review.get": async ({ tabId, scope, rev }, reply, signal) => {
      if (!REVIEW_SCOPES.includes(scope)) throw new Error(`Review has no scope called “${scope}”.`)
      const result = await this.reviewWithRev(tabId, scope, rev, signal)
      return reply({
        type: "review",
        tabId,
        scope,
        ...(result.rev !== undefined ? { rev: result.rev } : {}),
        ...(result.unchanged ? { unchanged: true } : {}),
        files: result.files,
      })
    },
  }

  private releaseTimer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly store: Store,
    private readonly broadcast: Send,
    private readonly loopStore: LoopStore,
  ) {
    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = undefined
      void this.releaseCheckpoints()
    }, 0)
    this.releaseTimer.unref()
  }

  stop() {
    if (this.releaseTimer) {
      clearTimeout(this.releaseTimer)
      this.releaseTimer = undefined
    }
  }

  private releaseCheckpoints() {
    return releaseCheckpoints(this.loopStore.allCheckpoints())
  }

  begin(tabId: string): Promise<void> | undefined {
    if (this.store.thread(tabId).threadStart) return undefined
    const project = this.store.projectOf(tabId)
    const still = this.store.watch(tabId)
    return captureWithin(project, BASELINE_WAIT_MS).then((threadStart) => {
      if (!threadStart || !still()) return
      this.store.updateThread(tabId, { threadStart })
    })
  }

  noteTurnStart(tabId: string, messageId: string) {
    const tab = this.store.findTab(tabId)
    if (!tab) return
    const thread = this.store.thread(tabId)
    const preSha = thread.turnTo ?? thread.threadStart
    if (!preSha) return
    const threadId = this.store.ensureThreadId(tabId)
    this.loopStore.saveTurnCheckpointById(threadId, tab.project, messageId, preSha)
  }

  checkpointBefore(tabId: string, messageId: string): string | undefined {
    const threadId = this.store.threadIdOf(tabId)
    return threadId ? this.loopStore.getTurnCheckpointById(threadId, messageId) : undefined
  }

  end(tabId: string, message: string, current: () => boolean, resultId?: string): Promise<void> {
    const end = this.finish(tabId, message, current, resultId)
    this.ends.set(tabId, end)
    return end
  }

  private async finish(tabId: string, message: string, current: () => boolean, resultId?: string) {
    const tab = this.store.findTab(tabId)
    if (!tab) return
    const still = this.store.watch(tabId)
    const to = await capture(tab.project).catch((error) => {
      if (!current()) return undefined
      this.broadcast({ type: "error", message: `Comet could not record what the turn in “${tab.title}” changed`, detail: errorMessage(error) })
      const { turnTo } = this.store.thread(tabId)
      this.failures.set(tabId, { why: errorMessage(error), current: () => still() && this.store.thread(tabId).turnTo === turnTo })
      return undefined
    })
    if (!to || !current()) return
    this.failures.delete(tabId)
    const from = this.store.thread(tabId).turnTo ?? this.store.thread(tabId).threadStart
    this.store.updateThread(tabId, { turnTo: to, ...(from ? { turnFrom: from } : { threadStart: to }) })
    await this.recordBranch(tabId)
    const threadId = this.store.threadIdOf(tabId)
    if (threadId && from) this.loopStore.saveTurnCheckpointById(threadId, tab.project, message, from, to)
    if (!from) return
    const files = await checkpointSummary(tab.project, from, to).catch(() => [])
    if (!files.length || !current()) return
    const endedAt = Date.now()
    const resolvedId = this.store.threadIdOf(tabId)
    if (resolvedId) this.loopStore.saveTurnChangesById(resolvedId, tab.project, message, files, endedAt, resultId)
    this.broadcast({ type: "session.event", tabId, event: { kind: "item", item: changesItem(message, files) } })
  }

  changedByOthers(tabId: string, messages: readonly string[], since: number, wholeCheckout = false): string[] {
    const project = this.store.projectOf(tabId)
    const threadId = this.store.threadIdOf(tabId)
    const own = threadId ? this.loopStore.getTurnChangesById(threadId).byMessage : {}
    const ours = new Set(messages.flatMap((message) => (own[message] ?? []).map((file) => file.path)))
    const folders = new Set<string>()
    const addFolder = (dir: string | undefined) => {
      if (!dir) return
      folders.add(dir)
      try {
        folders.add(realpathSync(dir))
      } catch {
      }
    }
    addFolder(project)
    addFolder(checkoutRoot(project))
    for (const { project: otherProject } of this.store.threadsIn(project)) addFolder(otherProject)
    return this.loopStore.changedByOthers([...folders], threadId, since, wholeCheckout ? undefined : ours, threadId ? undefined : new Set(messages))
  }

  withSummaries(threadId: string | undefined, items: readonly ThreadItem[]): ThreadItem[] {
    const sql = threadId ? this.loopStore.getTurnChangesById(threadId) : undefined
    return items.flatMap((item) => {
      if (item.type !== "result") return [item]
      const byResult = sql?.byResult[item.id]
      if (byResult) return [item, changesItem(byResult.messageId, byResult.files)]
      const message = resultMessage(item.id)
      const files = sql?.byMessage[message]
      return files ? [item, changesItem(message, files)] : [item]
    })
  }

  async recordBranch(tabId: string) {
    const tab = this.store.findTab(tabId)
    const still = this.store.watch(tabId)
    const branch = tab && (await currentBranch(tab.project))
    if (branch && still() && branch !== this.store.thread(tabId).branch) {
      this.store.updateThread(tabId, { branch })
    }
  }

  async startIn(project: string): Promise<Pick<TabThread, "threadStart" | "turnFrom" | "turnTo" | "branch">> {
    const [threadStart, branch] = await Promise.all([capture(project).catch(() => undefined), currentBranch(project).catch(() => undefined)])
    return { threadStart, turnFrom: undefined, turnTo: threadStart, branch }
  }

  /** A Git failure, such as a diff too large to read, reaches the user and never reads as no changes. */
  async review(tabId: string, scope: ReviewScope): Promise<FileChange[]> {
    return (await this.reviewWithRev(tabId, scope)).files
  }

  async reviewWithRev(tabId: string, scope: ReviewScope, knownRev?: string, signal?: AbortSignal): Promise<ChangesWithRev> {
    if (signal?.aborted) throw reviewAborted()
    const project = this.store.projectOf(tabId)
    const read = <T>(changes: Promise<T>) =>
      changes.catch((error) => {
        if (signal?.aborted) throw error
        throw new Error(`Review could not read the changes. ${errorMessage(error)}`)
      })
    if (scope === "thread" || scope === "turn") {
      await this.ends.get(tabId)
      if (signal?.aborted) throw reviewAborted()
      const failure = this.failures.get(tabId)
      if (failure?.current()) throw new Error(`Review could not read the changes. ${failure.why}`)
      const thread = this.store.thread(tabId)
      const from = scope === "thread" ? thread.threadStart : thread.turnFrom
      const rev = from && thread.turnTo ? `${from}:${thread.turnTo}` : "empty"
      if (knownRev && knownRev === rev) return { rev, unchanged: true, files: [] }
      return { rev, unchanged: false, files: from && thread.turnTo ? await read(checkpointChanges(project, from, thread.turnTo, signal)) : [] }
    }
    return read(changesSinceWithRev(project, scope === "git" ? headTree : branchBase, knownRev, signal))
  }

  forget(tabId: string) {
    this.ends.delete(tabId)
    this.failures.delete(tabId)
  }
}

const changesItem = (message: string, files: readonly ChangedFile[]): ThreadItem => ({ type: "changes", id: `changes:${message}`, files })
