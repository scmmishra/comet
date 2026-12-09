import { REVIEW_SCOPES, type AgentId, type ChangedFile, type FileChange, type ReviewScope, type ThreadItem } from "@comet/protocol"
import { realpathSync } from "node:fs"
import { threadKey, type LoopStore } from "../engine/store"
import { resultMessage } from "../engine/turn-items"
import { branchBase, capture, captureWithin, changesSinceWithRev, checkpointChanges, checkpointSummary, headTree, releaseCheckpoints, type ChangesWithRev } from "../engine/git/checkpoints"
import { errorMessage } from "../platform/errors"
import type { Handlers, Send } from "../platform/handlers"
import { currentBranch } from "../engine/git/space"
import { checkoutRoot } from "../engine/git/worktrees"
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

  /** Pre-turn checkpoints captured before `onSessionId` binds the session. */
  private readonly pendingStarts = new Map<string, { readonly messageId: string; readonly preSha: string }>()

  readonly handlers: Handlers<"review.get"> = {
    "review.get": async ({ tabId, scope, rev }, reply) => {
      if (!REVIEW_SCOPES.includes(scope)) throw new Error(`Review has no scope called “${scope}”.`)
      const result = await this.reviewWithRev(tabId, scope, rev)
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

  constructor(
    private readonly store: Store,
    private readonly broadcast: Send,
    private readonly loopStore: LoopStore,
  ) {
    void this.releaseCheckpoints()
  }

  /**
   * Lets Git prune the checkpoints no saved thread names any more, such as those of a cleared thread. It
   * runs once at start, so it never races a checkpoint being taken.
   */
  private releaseCheckpoints() {
    return releaseCheckpoints([
      ...this.store.allThreads().map(({ project, thread }) => ({ project, commits: checkpointsOf(thread) })),
      ...this.loopStore.allCheckpoints(),
    ])
  }

  /**
   * Takes the checkpoint a thread's turns are measured from, before its first. Undefined once it has one. A
   * thread that gets none lists no changes for its first turn, and measures the next from where that one ended.
   */
  begin(tabId: string): Promise<void> | undefined {
    if (this.store.thread(tabId).threadStart) return undefined
    const project = this.store.projectOf(tabId)
    const agent = this.store.agentOf(tabId)
    const still = this.store.watch(tabId)
    return captureWithin(project, BASELINE_WAIT_MS).then((threadStart) => {
      if (!threadStart || !still()) return
      this.store.updateThread(tabId, { threadStart })
      const { sessionId } = this.store.thread(tabId)
      if (sessionId) this.loopStore.setCheckpoints(agent, sessionId, project, { threadStart })
    })
  }

  /** Records the pre-turn checkpoint for `messageId` so file restore can revert to before the turn. */
  noteTurnStart(tabId: string, messageId: string) {
    const tab = this.store.findTab(tabId)
    if (!tab) return
    const thread = this.store.thread(tabId)
    const preSha = thread.turnTo ?? thread.threadStart
    if (!preSha) return
    if (thread.sessionId) this.loopStore.saveTurnCheckpoint(this.store.agentOf(tabId), thread.sessionId, tab.project, messageId, preSha)
    else this.pendingStarts.set(tabId, { messageId, preSha })
  }

  /** Syncs existing thread checkpoints and any pending turn-start checkpoint once a session binds its ID. */
  onSessionBound(tabId: string, agent: AgentId, sessionId: string) {
    const tab = this.store.findTab(tabId)
    if (!tab) return
    const thread = this.store.thread(tabId)
    if (thread.threadStart || thread.turnTo) {
      this.loopStore.setCheckpoints(agent, sessionId, tab.project, {
        threadStart: thread.threadStart,
        turnFrom: thread.turnFrom,
        turnTo: thread.turnTo,
        branch: thread.branch,
      })
    }
    const pending = this.pendingStarts.get(tabId)
    if (pending) {
      this.pendingStarts.delete(tabId)
      this.loopStore.saveTurnCheckpoint(agent, sessionId, tab.project, pending.messageId, pending.preSha)
    }
  }

  checkpointBefore(tabId: string, messageId: string): string | undefined {
    const { sessionId } = this.store.thread(tabId)
    return sessionId ? this.loopStore.getTurnCheckpoint(this.store.agentOf(tabId), sessionId, messageId) : undefined
  }

  /** A turn's result came. Ends it, and resolves once the next turn may start. `current` says whether its session still runs the tab's thread. */
  end(tabId: string, message: string, current: () => boolean, resultId?: string): Promise<void> {
    const end = this.finish(tabId, message, current, resultId)
    this.ends.set(tabId, end)
    return end
  }

  /**
   * Ends a turn, stopped and failed ones too, after T3 Code. It takes the checkpoint the next turn starts
   * from, lists the files the turn changed under its answer and saves the list for when the thread is
   * restored. A turn that a finished background task started runs from the turn before it, like any other.
   * Files a branch switch or a pull brought in are left out. A turn that changed nothing gets no summary.
   */
  private async finish(tabId: string, message: string, current: () => boolean, resultId?: string) {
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
    const afterBranch = this.store.thread(tabId)
    if (afterBranch.sessionId) {
      this.loopStore.setCheckpoints(this.store.agentOf(tabId), afterBranch.sessionId, tab.project, {
        threadStart: afterBranch.threadStart,
        turnFrom: afterBranch.turnFrom,
        turnTo: afterBranch.turnTo,
        branch: afterBranch.branch,
      })
      if (from) this.loopStore.saveTurnCheckpoint(this.store.agentOf(tabId), afterBranch.sessionId, tab.project, message, from, to)
    }
    this.pendingStarts.delete(tabId)
    if (!from) return
    const files = await checkpointSummary(tab.project, from, to).catch(() => [])
    if (!files.length || !current()) return
    const endedAt = Date.now()
    const { turnChanges, turnEnded, sessionId } = this.store.thread(tabId)
    this.store.updateThread(tabId, { turnChanges: { ...turnChanges, [message]: files }, turnEnded: { ...turnEnded, [message]: endedAt } })
    if (sessionId) this.loopStore.saveTurnChanges(this.store.agentOf(tabId), sessionId, tab.project, message, files, endedAt, resultId)
    this.broadcast({ type: "session.event", tabId, event: { kind: "item", item: changesItem(message, files) } })
  }

  /**
   * The files a tab's turns from `messages` on changed that another thread in its checkout also changed, in a
   * turn that ended after `since`. A restore of the tab's files would undo that thread's change. A turn lists
   * every change in the checkout while it ran, so a turn that ran beside the tab's lists the tab's changes too.
   * Turns that ended before Comet kept when they ended are left out.
   */
  changedByOthers(tabId: string, messages: readonly string[], since: number, wholeCheckout = false): string[] {
    const project = this.store.projectOf(tabId)
    const { turnChanges = {}, sessionId } = this.store.thread(tabId)
    const sqlOwn = sessionId ? this.loopStore.getTurnChanges(this.store.agentOf(tabId), sessionId).byMessage : {}
    const ours = new Set(messages.flatMap((message) => (turnChanges[message] ?? sqlOwn[message] ?? []).map((file) => file.path)))
    const theirs = new Set<string>()
    const folders = new Set<string>()
    const addFolder = (dir: string | undefined) => {
      if (!dir) return
      folders.add(dir)
      try {
        folders.add(realpathSync(dir))
      } catch {
        // Ignore synthetic test folders that do not exist on disk.
      }
    }
    addFolder(project)
    addFolder(checkoutRoot(project))
    for (const { tabId: other, project: otherProject, thread } of this.store.threadsIn(project)) {
      addFolder(otherProject)
      if (other === tabId) continue
      for (const [message, ended] of Object.entries(thread.turnEnded ?? {})) {
        if (ended <= since) continue
        for (const { path } of thread.turnChanges?.[message] ?? []) if (wholeCheckout || ours.has(path)) theirs.add(path)
      }
    }
    const selfThreadKey = sessionId ? threadKey(this.store.agentOf(tabId), sessionId) : undefined
    for (const path of this.loopStore.changedByOthers([...folders], selfThreadKey, since, wholeCheckout ? undefined : ours, new Set(messages))) theirs.add(path)
    return [...theirs]
  }

  /** A thread read back, with each turn's saved summary after its result. */
  withSummaries({ turnChanges = {} }: TabThread, items: readonly ThreadItem[], session?: { readonly agent: AgentId; readonly sessionId: string }): ThreadItem[] {
    const sql = session ? this.loopStore.getTurnChanges(session.agent, session.sessionId) : undefined
    return items.flatMap((item) => {
      if (item.type !== "result") return [item]
      const byResult = sql?.byResult[item.id]
      if (byResult) return [item, changesItem(byResult.messageId, byResult.files)]
      const message = resultMessage(item.id)
      const files = sql?.byMessage[message] ?? turnChanges[message]
      return files ? [item, changesItem(message, files)] : [item]
    })
  }

  /** Notes the branch the tab's thread runs on now. A detached HEAD keeps the branch it last ran on. */
  async recordBranch(tabId: string) {
    const tab = this.store.findTab(tabId)
    const still = this.store.watch(tabId)
    const branch = tab && (await currentBranch(tab.project))
    if (branch && still() && branch !== this.store.thread(tabId).branch) {
      this.store.updateThread(tabId, { branch })
      const { sessionId } = this.store.thread(tabId)
      if (sessionId) this.loopStore.setCheckpoints(this.store.agentOf(tabId), sessionId, tab.project, { branch })
    }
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
    return (await this.reviewWithRev(tabId, scope)).files
  }

  /** Like `review`, but checks `knownRev` and skips computing file diffs when unchanged. */
  async reviewWithRev(tabId: string, scope: ReviewScope, knownRev?: string): Promise<ChangesWithRev> {
    const project = this.store.projectOf(tabId)
    const read = <T>(changes: Promise<T>) =>
      changes.catch((error) => {
        throw new Error(`Review could not read the changes. ${errorMessage(error)}`)
      })
    if (scope === "thread" || scope === "turn") {
      await this.ends.get(tabId)
      const failure = this.failures.get(tabId)
      if (failure?.current()) throw new Error(`Review could not read the changes. ${failure.why}`)
      const thread = this.store.thread(tabId)
      const from = scope === "thread" ? thread.threadStart : thread.turnFrom
      const rev = from && thread.turnTo ? `${from}:${thread.turnTo}` : "empty"
      if (knownRev && knownRev === rev) return { rev, unchanged: true, files: [] }
      return { rev, unchanged: false, files: from && thread.turnTo ? await read(checkpointChanges(project, from, thread.turnTo)) : [] }
    }
    return read(changesSinceWithRev(project, scope === "git" ? headTree : branchBase, knownRev))
  }

  forget(tabId: string) {
    this.ends.delete(tabId)
    this.failures.delete(tabId)
    this.pendingStarts.delete(tabId)
  }
}

const changesItem = (message: string, files: readonly ChangedFile[]): ThreadItem => ({ type: "changes", id: `changes:${message}`, files })
