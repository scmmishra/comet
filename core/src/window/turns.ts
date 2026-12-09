import { REVIEW_SCOPES, type ChangedFile, type FileChange, type ReviewScope, type ThreadItem } from "@comet/protocol"
import { resultMessage } from "../agents/turn-items"
import { branchBase, capture, captureWithin, changesSince, checkpointChanges, headTree, releaseCheckpoints } from "../checkpoints"
import { errorMessage } from "../errors"
import type { Handlers, Send } from "../handlers"
import { currentBranch } from "../space"
import { checkpointsOf, type TabThread } from "./state"
import type { Store } from "./store"

/** How long a thread's first prompt waits for the checkpoint its turns are measured from. */
const BASELINE_WAIT_MS = 5_000

/** The checkpoints each thread's turns run between, and what Review and a turn's summary read from them. */
export class Turns {
  /** Each tab's last turn being ended. Review waits for it, so it reads the checkpoint the turn ends on. */
  private readonly ends = new Map<string, Promise<void>>()

  /** Why the last turn of a tab's thread has no checkpoint, so Review never shows an earlier turn in its place. */
  private readonly failures = new Map<string, { readonly why: string; readonly current: () => boolean }>()

  readonly handlers: Handlers<"review.get"> = {
    "review.get": async ({ tabId, scope }, reply) => {
      if (!REVIEW_SCOPES.includes(scope)) throw new Error(`Review has no scope called “${scope}”.`)
      return reply({ type: "review", tabId, scope, files: await this.review(tabId, scope) })
    },
  }

  constructor(
    private readonly store: Store,
    private readonly broadcast: Send,
  ) {
    void this.releaseCheckpoints()
  }

  /**
   * Lets Git prune the checkpoints no saved thread names any more, such as those of a cleared thread. It
   * runs once at start, so it never races a checkpoint being taken.
   */
  private releaseCheckpoints() {
    return releaseCheckpoints(this.store.allThreads().map(({ project, thread }) => ({ project, commits: checkpointsOf(thread) })))
  }

  /**
   * Takes the checkpoint a thread's turns are measured from, before its first. Undefined once it has one. A
   * thread that gets none lists no changes for its first turn, and measures the next from where that one ended.
   */
  begin(tabId: string): Promise<void> | undefined {
    if (this.store.thread(tabId).threadStart) return undefined
    const still = this.store.watch(tabId)
    return captureWithin(this.store.projectOf(tabId), BASELINE_WAIT_MS).then((threadStart) => {
      if (threadStart && still()) this.store.updateThread(tabId, { threadStart })
    })
  }

  /** A turn's result came. Ends it, and resolves once the next turn may start. `current` says whether its session still runs the tab's thread. */
  end(tabId: string, message: string, current: () => boolean): Promise<void> {
    const end = this.finish(tabId, message, current)
    this.ends.set(tabId, end)
    return end
  }

  /**
   * Ends a turn, stopped and failed ones too, after T3 Code. It takes the checkpoint the next turn starts
   * from, lists the files the turn changed under its answer and saves the list for when the thread is
   * restored. A turn that a finished background task started runs from the turn before it, like any other.
   * Files a branch switch or a pull brought in are left out. A turn that changed nothing gets no summary.
   */
  private async finish(tabId: string, message: string, current: () => boolean) {
    const tab = this.store.findTab(tabId)
    if (!tab) return
    // A Git failure leaves the turn with no list of changes, so the user is told why.
    const still = this.store.watch(tabId)
    const to = await capture(tab.project).catch((error) => {
      if (!current()) return undefined
      this.broadcast({ type: "error", message: `Comet could not record what the turn in “${tab.title}” changed`, detail: errorMessage(error) })
      // A move into a worktree starts the thread from a checkpoint of its own, in the same tab.
      const { turnTo } = this.store.thread(tabId)
      this.failures.set(tabId, { why: errorMessage(error), current: () => still() && this.store.thread(tabId).turnTo === turnTo })
      return undefined
    })
    if (!to || !current()) return
    this.failures.delete(tabId)
    const from = this.store.thread(tabId).turnTo ?? this.store.thread(tabId).threadStart
    this.store.updateThread(tabId, { turnTo: to, ...(from ? { turnFrom: from } : { threadStart: to }) })
    await this.recordBranch(tabId)
    if (!from) return
    const files = (await checkpointChanges(tab.project, from, to).catch(() => [])).map(({ patch: _patch, ...file }) => file)
    if (!files.length || !current()) return
    const { turnChanges, turnEnded } = this.store.thread(tabId)
    this.store.updateThread(tabId, { turnChanges: { ...turnChanges, [message]: files }, turnEnded: { ...turnEnded, [message]: Date.now() } })
    this.broadcast({ type: "session.event", tabId, event: { kind: "item", item: changesItem(message, files) } })
  }

  /**
   * The files a tab's turns from `messages` on changed that another thread in its checkout also changed, in a
   * turn that ended after `since`. A restore of the tab's files would undo that thread's change. A turn lists
   * every change in the checkout while it ran, so a turn that ran beside the tab's lists the tab's changes too.
   * Turns that ended before Comet kept when they ended are left out.
   */
  changedByOthers(tabId: string, messages: readonly string[], since: number): string[] {
    const own = this.store.thread(tabId).turnChanges ?? {}
    const ours = new Set(messages.flatMap((message) => (own[message] ?? []).map((file) => file.path)))
    const theirs = new Set<string>()
    for (const { tabId: other, thread } of this.store.threadsIn(this.store.projectOf(tabId))) {
      if (other === tabId) continue
      for (const [message, ended] of Object.entries(thread.turnEnded ?? {})) {
        if (ended <= since) continue
        for (const { path } of thread.turnChanges?.[message] ?? []) if (ours.has(path)) theirs.add(path)
      }
    }
    return [...theirs]
  }

  /** A thread read back, with each turn's saved summary after its result. */
  withSummaries({ turnChanges = {} }: TabThread, items: readonly ThreadItem[]): ThreadItem[] {
    return items.flatMap((item) => {
      const files = item.type === "result" ? turnChanges[resultMessage(item.id)] : undefined
      return files ? [item, changesItem(resultMessage(item.id), files)] : [item]
    })
  }

  /** Notes the branch the tab's thread runs on now. A detached HEAD keeps the branch it last ran on. */
  async recordBranch(tabId: string) {
    const tab = this.store.findTab(tabId)
    const still = this.store.watch(tabId)
    const branch = tab && (await currentBranch(tab.project))
    if (branch && still() && branch !== this.store.thread(tabId).branch) this.store.updateThread(tabId, { branch })
  }

  /** What a thread that moves into another folder starts over from: Review measures from the files there, and the thread runs on the branch there. */
  async startIn(project: string): Promise<Pick<TabThread, "threadStart" | "turnFrom" | "turnTo" | "branch">> {
    const [threadStart, branch] = await Promise.all([capture(project).catch(() => undefined), currentBranch(project).catch(() => undefined)])
    return { threadStart, turnFrom: undefined, turnTo: threadStart, branch }
  }

  /**
   * What changed in a tab's project in the span `scope` names. The thread and last-turn scopes compare
   * checkpoints, after T3 Code, so they show finished turns. A thread with no finished turn has none, and
   * neither has a folder that is not a Git repo. A Git failure, such as a diff too large to read, reaches
   * the user, so it never reads as no changes.
   */
  async review(tabId: string, scope: ReviewScope): Promise<FileChange[]> {
    const project = this.store.projectOf(tabId)
    const read = (changes: Promise<FileChange[]>) =>
      changes.catch((error) => {
        throw new Error(`Review could not read the changes. ${errorMessage(error)}`)
      })
    if (scope === "thread" || scope === "turn") {
      await this.ends.get(tabId)
      const failure = this.failures.get(tabId)
      if (failure?.current()) throw new Error(`Review could not read the changes. ${failure.why}`)
      const thread = this.store.thread(tabId)
      const from = scope === "thread" ? thread.threadStart : thread.turnFrom
      return from && thread.turnTo ? read(checkpointChanges(project, from, thread.turnTo)) : []
    }
    return read(changesSince(project, scope === "git" ? headTree : branchBase))
  }

  forget(tabId: string) {
    this.ends.delete(tabId)
    this.failures.delete(tabId)
  }
}

const changesItem = (message: string, files: readonly ChangedFile[]): ThreadItem => ({ type: "changes", id: `changes:${message}`, files })
