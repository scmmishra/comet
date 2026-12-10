import type { AgentId, ThreadSummary } from "@comet/protocol"
import { realpathSync } from "node:fs"
import { requireFeature, type Rewound } from "../engine/driver"
import type { LoopStore } from "../engine/store"
import type { Handlers, Send } from "../platform/handlers"
import { capture, captureRestoreBackup, restoreCheckpoint } from "../engine/git/checkpoints"
import { errorMessage } from "../platform/errors"
import { CHECKOUT_TIMEOUT_MS, git } from "../engine/git/git"
import { isProjectFolder } from "../engine/project/project-path"
import { listWorktrees, mainCheckout, samePath } from "../engine/git/worktrees"
import type { SessionHooks, Sessions } from "./sessions"
import { handOffAgain, refSession, threadRef } from "./state"
import { publicSessionId, type Store } from "./store"
import type { Transcripts } from "./transcripts"
import type { Turns } from "./turns"

/** How many files a refused restore names. */
const LISTED_FILES = 3

type ThreadMessage = "thread.resume" | "thread.clear" | "thread.rename" | "thread.fork" | "thread.rewind" | "thread.delete" | "branch.restore"

/** What the user does to a tab's thread as a whole, and the threads a project has. */
export class Threads {
  /** Threads being deleted. No tab has one any more, and no list may offer it. */
  private readonly deleting = new Set<string>()

  readonly handlers: Handlers<ThreadMessage> = {
    "thread.resume": ({ tabId, agent, threadId }, reply) => this.resume(tabId, agent, threadId, reply),
    "thread.clear": ({ tabId }) => this.clear(tabId),
    "thread.rename": ({ tabId, title }) => this.rename(tabId, title),
    "thread.fork": ({ tabId, messageId }, reply) => this.fork(tabId, reply, messageId),
    "thread.rewind": ({ tabId, messageId, restoreFiles }, reply) => this.rewind(tabId, messageId, restoreFiles, reply),
    "thread.delete": ({ tabId }) => this.delete(tabId),
    "branch.restore": ({ tabId }) => this.restoreBranch(tabId),
  }

  constructor(
    private readonly store: Store,
    private readonly sessions: Sessions,
    private readonly turns: Turns,
    private readonly transcripts: Transcripts,
    private readonly hooks: Pick<SessionHooks, "broadcast" | "agents" | "stale">,
    private readonly loopStore: LoopStore,
  ) {}

  /** Continues a past thread in a tab, on the agent it ran on. The tab may hold a session that never sent a message; the thread replaces it. What waits in the tab stays for the user to send. */
  private async resume(tabId: string, agent: AgentId, threadId: string, reply: Send) {
    const tab = this.store.tab(tabId)
    // An agent Comet does not run is refused before the tab's own session closes.
    this.hooks.agents.get(agent)
    this.sessions.close(tabId)
    this.turns.forget(tabId)
    const existing = this.loopStore.resolveThread(agent, threadId)
    const targetId = existing ? existing.id : this.loopStore.ensureByNative(agent, threadId, tab.project, { updatedAt: 0 })
    this.store.bindThread(tabId, targetId)
    await this.transcripts.show(tabId, reply)
  }

  /** Starts a fresh session in a tab, as /clear asks. The tab keeps its plugin key and its queue, and its thread starts empty. */
  private clear(tabId: string) {
    this.sessions.close(tabId)
    this.turns.forget(tabId)
    const tab = this.store.tab(tabId)
    const key = this.store.threadKeyOf(tabId)
    const nextId = key ? this.loopStore.createThread({ project: tab.project, pluginKey: key }) : undefined
    this.store.bindThread(tabId, nextId)
    this.hooks.broadcast({ type: "session.history", tabId, items: [] })
  }

  /** Names a tab and its session, updating LoopStore for all agents and native drivers when supported. */
  private async rename(tabId: string, title: string) {
    const name = title.trim()
    if (!name) throw new Error("A thread needs a name.")
    const { agent, project, row } = this.started(tabId)
    requireFeature(agent, "rename", "rename a thread")
    if (agent.threads.rename && row.nativeSessionId) await agent.threads.rename(project, row.nativeSessionId, name)
    this.loopStore.updateThreadById(row.id, { title: name })
    this.store.renameTab(tabId, name)
    this.hooks.broadcast({ type: "tab.title", tabId, title: name })
    this.listsStale(project)
  }

  /**
   * Copies a tab's session into a new one, under the tab's name, for the app to open beside it. Given
   * one of the user's messages, the copy ends with that message's turn. A copy of a handed-off thread continues
   * what the thread does. Drivers without native fork clone the mirrored thread in `LoopStore` and replay
   * prior turns on first send.
   */
  private async fork(tabId: string, reply: Send, messageId?: string) {
    const { agent, project, row } = this.started(tabId)
    requireFeature(agent, "fork", "fork a thread")
    if (messageId) await this.requireSinceHandoff(tabId, messageId, "fork")
    const title = `${this.store.tab(tabId).title} (fork)`
    const upTo = messageId ?? (await this.lastKept(tabId))
    const handoff = this.store.handoffOf(tabId)
    let publicForkId: string
    if (agent.threads.fork && row.nativeSessionId) {
      const nativeForkId = await agent.threads.fork(project, row.nativeSessionId, { title, ...(upTo ? { messageId: upTo } : {}) })
      const forkId = this.loopStore.createThread({
        project,
        driver: agent.id,
        nativeSessionId: nativeForkId,
        title,
        branch: row.branch,
        forkedFrom: row.id,
        handoff,
      })
      if (!upTo || this.loopStore.hasMessageById(row.id, upTo)) this.loopStore.copyItemsById(row.id, forkId, upTo)
      publicForkId = nativeForkId
    } else {
      await this.transcripts.readThread(row.id, agent.id, project, row.nativeSessionId)
      const forkId = this.loopStore.createFork(row.id, {
        driver: agent.id,
        project,
        title,
        upToMessageId: upTo,
        replayReason: "fork",
        handoff,
      })
      publicForkId = forkId
    }
    this.listsStale(project)
    reply({ type: "thread.forked", tabId, agent: agent.id, threadId: publicForkId, title })
  }

  /**
   * The user's last message before a rewind that waits for the next turn. The transcript still holds the
   * rewound messages, so a copy of the whole thread would bring them back. Undefined with no such rewind.
   */
  private async lastKept(tabId: string) {
    const { rewind } = this.store.thread(tabId)
    if (!rewind) return undefined
    const { agent, project, row } = this.started(tabId)
    const items = await this.transcripts.readThread(row.id, agent.id, project, row.nativeSessionId)
    const cut = items.findIndex((item) => item.id === rewind.from)
    return (cut < 0 ? items : items.slice(0, cut)).findLast((item) => item.type === "user")?.id
  }

  /**
   * Takes a tab's thread back to before one of the user's messages, so the user can send it again,
   * changed. The agent forgets that message and what followed. With `restoreFiles`, the files the agent's
   * tools changed since go back as they were, unless another tab in the checkout could lose its work. An
   * agent whose transcript keeps the old messages until the next turn runs names where the thread resumes,
   * and the thread hides them until then.
   */
  private async rewind(tabId: string, messageId: string, restoreFiles: boolean, reply: Send) {
    const { agent } = this.started(tabId)
    requireFeature(agent, "rewind", "rewind a thread")
    if (restoreFiles) requireFeature(agent, "restore-files", "restore the files a thread changed")
    this.sessions.requireIdle(tabId, "rewind the thread")
    await this.sessions.pause(tabId, () => this.rewindPaused(tabId, messageId, restoreFiles, reply))
  }

  private async rewindPaused(tabId: string, messageId: string, restoreFiles: boolean, reply: Send) {
    const { agent, project, row } = this.started(tabId)
    const still = this.store.watch(tabId)
    const requireStill = () => {
      if (!still()) throw new Error("The thread left the tab before it was rewound.")
    }
    await this.requireSinceHandoff(tabId, messageId, "rewind")
    await this.requireAfterMove(tabId, messageId)
    const nativeRewind = (!!agent.threads.rewind && !!row.nativeSessionId) || agent.features.includes("live-rewind")
    let mirrorItems: readonly Awaited<ReturnType<Transcripts["readThread"]>>[number][] | undefined
    let cutIndex = -1
    if (!nativeRewind) {
      mirrorItems = await this.transcripts.readThread(row.id, agent.id, project, row.nativeSessionId)
      cutIndex = mirrorItems.findIndex((item) => item.id === messageId && item.type === "user")
      if (cutIndex < 0) throw new Error("Comet could not find that message in the thread's transcript.")
    }
    const nativeRestore = agent.features.includes("native-restore-files")
    if (restoreFiles) {
      await this.requireOwnFiles(tabId, messageId, !nativeRestore)
      requireStill()
      // The files go back first, while the transcript still holds the messages that changed them.
      if (nativeRestore) {
        await this.sessions.restoreFiles(tabId, messageId)
        this.hooks.stale(project, "space")
      } else {
        const checkpoint = this.turns.checkpointBefore(tabId, messageId)
        if (!checkpoint) throw new Error("Comet has no Git checkpoint from before that message, so it cannot restore files. Rewind without restoring files instead.")
        const backup = await captureRestoreBackup(project)
        requireStill()
        await restoreCheckpoint(project, checkpoint)
        this.hooks.stale(project, "space")
        if (backup) this.hooks.broadcast({ type: "notice", message: `Saved pre-restore snapshot ${backup.slice(0, 8)} before restoring files. Undo with \`comet restore undo ${backup.slice(0, 8)}\`.` })
      }
    }
    requireStill()
    // A session that rewinds in place keeps the commands and agents it runs. A rewind to the first message starts a new one.
    const inPlace = await this.sessions.rewindLive(tabId, messageId)
    if (!inPlace || inPlace.empty) this.sessions.closeSession(tabId)
    const mirrorRewind = !inPlace && !(agent.threads.rewind && row.nativeSessionId)
    const rewound: Rewound =
      inPlace ??
      (agent.threads.rewind && row.nativeSessionId
        ? await agent.threads.rewind(project, row.nativeSessionId, messageId)
        : { empty: !mirrorItems!.slice(0, cutIndex).some((item) => item.type === "user") })
    // The last turn's checkpoints describe work the rewind took back. The next turn starts from the files as they are now.
    const turnTo = await capture(project).catch((error) => {
      this.hooks.broadcast({ type: "error", message: "Comet could not record the files the thread was rewound to, so Review starts again from the next message", detail: errorMessage(error) })
      return undefined
    })
    requireStill()
    this.loopStore.truncateFromById(row.id, messageId)
    if (mirrorRewind) {
      if (rewound.empty) {
        this.loopStore.deleteById(row.id)
        this.listsStale(project)
      } else {
        this.loopStore.updateThreadById(row.id, { replayReason: "rewind" })
      }
    }
    const thread = this.store.thread(tabId)
    // With no checkpoint of the files as they are now, the thread keeps none, and takes its first again before the
    // next turn. A turn measured from an older one would list what the rewind put back as its own changes.
    const checkpoints = { threadStart: turnTo && thread.threadStart, turnFrom: undefined, turnTo }
    // A rewind to the first message leaves nothing to resume, so the next message starts a new session. A
    // handed-off thread's next message carries the turns before the handoff again.
    const rewind = !rewound.empty && rewound.resumeAt ? { at: rewound.resumeAt, from: messageId } : undefined
    const handoff = rewound.empty ? row.handoff : undefined
    if (rewound.empty) {
      const needsRow = Boolean(thread.key || handoff || checkpoints.threadStart || checkpoints.turnTo)
      const freshId = needsRow
        ? this.loopStore.createThread({
            project,
            ...(thread.key ? { pluginKey: thread.key } : {}),
            ...(checkpoints.threadStart ? { threadStart: checkpoints.threadStart } : {}),
            ...(checkpoints.turnTo ? { turnTo: checkpoints.turnTo } : {}),
            ...(handoff ? { handoff: handOffAgain(handoff) } : {}),
          })
        : undefined
      this.store.bindThread(tabId, freshId)
    } else {
      // The context reading counted the turns the rewind took back. The next turn reads it again.
      this.store.updateThread(tabId, { ...checkpoints, rewind, context: undefined })
    }
    reply({ type: "thread.rewound", tabId, messageId })
    this.hooks.broadcast(this.transcripts.message(tabId, await this.transcripts.read(tabId)))
  }

  /** Refuses to rewind or fork a handed-off thread from a message its session never had: one sent before the handoff, to another agent. */
  private async requireSinceHandoff(tabId: string, messageId: string, action: string) {
    const handoff = this.store.handoffOf(tabId)
    if (!handoff) return
    const { agent, project, row } = this.started(tabId)
    const ids = (await this.transcripts.readThread(row.id, agent.id, project, row.nativeSessionId)).map((item) => item.id)
    if (!ids.includes(messageId)) {
      const fromAgent = this.transcripts.handoffSourceAgent(handoff)
      throw new Error(`That message went to ${this.hooks.agents.get(fromAgent).name} before the thread was handed to ${agent.name}, so the thread can ${action} only from a message sent since.`)
    }
  }

  /**
   * Refuses to restore files from `messageId` on when that could undo another thread's work. T3 Code restores
   * files only in a worktree of the thread's own. Comet's tabs share checkouts, so it refuses only when another tab
   * in the checkout works now, or when a thread there changed a file since the message that the restore would take back.
   */
  private async requireOwnFiles(tabId: string, messageId: string, wholeCheckout = false) {
    const others = this.store.threadsIn(this.store.projectOf(tabId)).filter((kept) => kept.tabId && kept.tabId !== tabId)
    if (others.some((kept) => this.sessions.working(kept.tabId!))) throw new Error("Another tab in this checkout is working. Restoring files could undo its work. Wait for it to finish, or rewind without restoring files.")
    const { agent, project, row } = this.started(tabId)
    const items = await this.transcripts.readThread(row.id, agent.id, project, row.nativeSessionId)
    const from = items.findIndex((item) => item.id === messageId)
    if (from < 0) return
    const sent = items[from]!
    const messages = items.slice(from).flatMap((item) => (item.type === "user" ? [item.id] : []))
    // With no time on the message, every turn another thread ran counts.
    const files = this.turns.changedByOthers(tabId, messages, (sent.type === "user" && sent.at) || 0, wholeCheckout)
    if (files.length) throw new Error(`Another tab in this checkout changed ${listed(files)} since this message. Restoring files would undo its work. Rewind without restoring files instead.`)
  }

  /** Refuses a rewind to the message whose turn moved the thread into its folder, or to one before it. Those turns ran in another folder. */
  private async requireAfterMove(tabId: string, messageId: string) {
    const { movedAt } = this.store.thread(tabId)
    if (!movedAt) return
    const { agent, project, row } = this.started(tabId)
    const ids = (await this.transcripts.readThread(row.id, agent.id, project, row.nativeSessionId)).map((item) => item.id)
    const [to, moved] = [ids.indexOf(messageId), ids.indexOf(movedAt)]
    if (moved >= 0 && to <= moved) throw new Error("The thread moved into this worktree after that message, so it can rewind only to a message sent here.")
  }

  /**
   * Deletes a tab's session from this Mac and starts the tab afresh. The session closes first, so
   * the agent stops writing to the transcript before it goes. Review's checkpoints go with the thread.
   */
  private async delete(tabId: string) {
    const { agent, project, row, sessionId } = this.started(tabId)
    requireFeature(agent, "delete", "delete a thread")
    const ref = threadRef(agent.id, sessionId)
    this.deleting.add(ref)
    try {
      this.clear(tabId)
      this.listsStale(project)
      this.loopStore.deleteById(row.id)
      if (row.nativeSessionId && agent.threads.delete) await agent.threads.delete(project, row.nativeSessionId)
    } finally {
      this.deleting.delete(ref)
      this.listsStale(project)
    }
  }

  /**
   * Switches the tab's project back to the branch its thread last ran on, after T3 Code. Git refuses
   * when uncommitted changes would be lost, and the user sees why. A switch changes the files under every
   * tab in the checkout, so none of them may be working.
   */
  private async restoreBranch(tabId: string) {
    const project = this.store.projectOf(tabId)
    const { branch } = this.store.thread(tabId)
    try {
      if (!branch) throw new Error("This thread has no branch to go back to.")
      for (const { tabId: other } of this.store.threadsIn(project)) if (other) this.sessions.requireIdle(other, "switch the branch")
      await git(project, ["switch", branch], { timeoutMs: CHECKOUT_TIMEOUT_MS })
    } finally {
      this.hooks.stale(project, "space")
    }
  }

  private started(tabId: string) {
    const row = this.store.threadRow(tabId)
    const sessionId = row ? publicSessionId(row) : undefined
    if (!row || !sessionId) throw new Error("The thread has not started yet.")
    return { agent: this.hooks.agents.get(this.store.agentOf(tabId)), project: this.store.projectOf(tabId), row, sessionId }
  }

  /** A repo's threads changed. Its main checkout and each folder a tab works in list them. */
  private listsStale(project: string) {
    const main = mainCheckout(project)
    const folders = this.store.saved.tabs.map((tab) => tab.project).filter((dir) => mainCheckout(dir) === main)
    for (const dir of new Set([main, ...folders])) this.hooks.stale(dir, "threads")
  }

  private resolvePublicId(ref: string): string {
    if (ref.includes("\n")) return refSession(ref)
    const parent = this.loopStore.getThreadById(ref)
    return parent ? (publicSessionId(parent) ?? parent.id) : ref
  }

  /**
   * The recent threads of a project and of the matching folders in its repo's other checkouts, across every
   * agent, newest first. Each names the folder it runs in.
   */
  async list(project: string): Promise<ThreadSummary[]> {
    const folders = (await listWorktrees(project)).map((worktree) => worktree.path)
    if (!folders.length) folders.push(project)
    // Memoize realpath and isProjectFolder per list() call to eliminate O(N*W) filesystem syscalls.
    const realCache = new Map<string, string>()
    const realOf = (dir: string): string => {
      let resolved = realCache.get(dir)
      if (resolved !== undefined) return resolved
      try {
        resolved = realpathSync(dir)
      } catch {
        resolved = dir
      }
      realCache.set(dir, resolved)
      return resolved
    }
    const folderByReal = new Map<string, string>()
    const queryFolders = new Set<string>([project, ...folders])
    for (const folder of folders) {
      const real = realOf(folder)
      if (!folderByReal.has(real)) folderByReal.set(real, folder)
      queryFolders.add(real)
    }
    queryFolders.add(realOf(project))
    const ours = (dir: string | undefined) => (dir ? folderByReal.get(realOf(dir)) : undefined)
    const dirOkCache = new Map<string, boolean>()
    const isFolderCached = (dir: string): boolean => {
      let ok = dirOkCache.get(dir)
      if (ok === undefined) {
        ok = isProjectFolder(dir)
        dirOkCache.set(dir, ok)
      }
      return ok
    }
    const mirroredRows = this.loopStore.listInFolders([...queryFolders])
    const mirroredByRef = new Map<string, (typeof mirroredRows)[number]>()
    for (const row of mirroredRows) {
      if (!row.driver) continue
      const publicId = publicSessionId(row)
      if (publicId) mirroredByRef.set(threadRef(row.driver, publicId), row)
    }

    const found = new Map<string, ThreadSummary>()
    const byAgent = await Promise.all(
      this.hooks.agents.all().map(async (agent) => {
        const targets = agent.listsRepoThreads ? [folders[0]!] : folders
        return {
          agent,
          lists: await Promise.all(targets.map(async (folder) => ({ folder, threads: await agent.threads.list(folder).catch(() => []) }))),
        }
      }),
    )
    for (const { agent, lists } of byAgent) {
      for (const { folder, threads } of lists) {
        for (const { dir, ...thread } of threads) {
          const ref = threadRef(agent.id, thread.id)
          if (found.has(ref) || this.deleting.has(ref)) continue
          const mirrored = mirroredByRef.get(ref) ?? this.loopStore.findByNative(agent.id, thread.id)
          // A thread runs where it last moved, else where its agent says it started, else where it was listed.
          const moved = mirrored?.project && isFolderCached(mirrored.project) ? mirrored.project : undefined
          const forkedFrom = mirrored?.forkedFrom ? this.resolvePublicId(mirrored.forkedFrom) : undefined
          found.set(ref, {
            ...thread,
            agent: agent.id,
            project: moved ?? ours(dir) ?? folder,
            ...(forkedFrom ? { forkedFrom } : {}),
          })
        }
      }
    }
    const available = new Set(this.hooks.agents.all().map((agent) => agent.id))
    for (const row of mirroredRows) {
      if (!row.driver || !available.has(row.driver)) continue
      const publicId = publicSessionId(row)
      if (!publicId) continue
      const ref = threadRef(row.driver, publicId)
      if (this.deleting.has(ref)) continue
      const forkedFrom = row.forkedFrom ? this.resolvePublicId(row.forkedFrom) : undefined
      const rowProject = ours(row.project) ?? (isFolderCached(row.project) ? row.project : undefined) ?? ours(row.originProject) ?? folders[0]!
      const existing = found.get(ref)
      if (existing) {
        found.set(ref, {
          ...existing,
          updatedAt: Math.max(existing.updatedAt, row.updatedAt),
          ...(existing.title || !row.title ? {} : { title: row.title }),
          ...(existing.forkedFrom ? {} : forkedFrom ? { forkedFrom } : {}),
        })
      } else {
        found.set(ref, {
          id: publicId,
          title: row.title,
          updatedAt: row.updatedAt,
          agent: row.driver,
          project: rowProject,
          ...(row.branch ? { branch: row.branch } : {}),
          ...(forkedFrom ? { forkedFrom } : {}),
        })
      }
    }
    return [...found.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }
}

/** Names up to three files, and counts the rest. */
function listed(files: readonly string[]) {
  const named = files.slice(0, LISTED_FILES)
  const rest = files.length - named.length
  if (rest) return `${named.join(", ")} and ${rest} more ${rest === 1 ? "file" : "files"}`
  return named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : named[0]!
}
