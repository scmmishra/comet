import type { ThreadItem, ThreadSummary } from "@comet/protocol"
import { requireFeature, type Driver, type Rewound } from "../engine/driver"
import type { Handlers, Send } from "../platform/handlers"
import { capture, captureRestoreBackup, restoreCheckpoint } from "../engine/git/checkpoints"
import type { MirroredThreadMeta } from "../engine/store"
import { mainCheckout, realPath } from "../platform/checkouts"
import { errorMessage } from "../platform/errors"
import { CHECKOUT_TIMEOUT_MS, git } from "../engine/git/git"
import { isProjectFolder } from "../engine/project/project-path"
import { listWorktrees } from "../engine/git/worktrees"
import type { SessionHooks, Sessions } from "./sessions"
import { handOffAgain, threadRef } from "./state"
import { publicSessionId, type Store } from "./store"
import type { Tabs } from "./tabs"
import type { Transcripts } from "./transcripts"
import type { Turns } from "./turns"

// The Mac names a tab after its first message only while the tab has this title (`NEW_TAB_TITLE` in `native/src/workspace.rs`).
const NEW_THREAD_TITLE = "New thread"
const memo = <K, V>(fn: (k: K) => V) => { const c = new Map<K, V>(); return (k: K) => (c.has(k) ? c.get(k)! : (c.set(k, fn(k)), c.get(k)!)) }
const listed = (files: readonly string[]) => {
  const named = files.slice(0, 3), rest = files.length - named.length
  return rest ? `${named.join(", ")} and ${rest} more ${rest === 1 ? "file" : "files"}` : named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : named[0]!
}

export class Threads {
  private readonly deleting = new Set<string>()
  readonly handlers: Handlers<"thread.resume" | "thread.clear" | "thread.rename" | "thread.fork" | "thread.rewind" | "thread.delete" | "branch.restore"> = {
    "thread.resume": async ({ tabId, agent, threadId }, reply) => {
      const tab = this.store.tab(tabId), ls = this.store.loopStore
      this.hooks.agents.get(agent); this.sessions.close(tabId)
      this.store.bindThread(tabId, ls.resolveThread(agent, threadId)?.id ?? ls.ensureByNative(agent, threadId, tab.project, { updatedAt: 0 }))
      await this.tabs.resumed(tabId, reply)
    },
    "thread.clear": ({ tabId }) => this.startOver([tabId]),
    "thread.rename": ({ tabId, title }) => this.rename(tabId, title),
    "thread.fork": ({ tabId, messageId, subagentId }, reply) => (subagentId ? this.forkTask(tabId, subagentId, reply) : this.fork(tabId, reply, messageId)),
    "thread.rewind": ({ tabId, messageId, restoreFiles }, reply) => this.rewind(tabId, messageId, restoreFiles, reply),
    "thread.delete": ({ tabId, sessionId }) => this.delete(tabId, sessionId),
    "branch.restore": ({ tabId }) => this.restoreBranch(tabId),
  }
  constructor(
    private readonly store: Store, private readonly sessions: Sessions, private readonly turns: Turns,
    private readonly transcripts: Transcripts, private readonly tabs: Pick<Tabs, "resumed" | "reload">, private readonly hooks: Pick<SessionHooks, "broadcast" | "agents" | "delegations" | "stale">,
  ) {}

  /** Takes the tabs off the thread they show. A plugin's thread passes its key and the user's queued messages on to the next. */
  private startOver(tabIds: readonly [string, ...string[]]) {
    const row = this.store.threadRow(tabIds[0]), { project } = this.store.tab(tabIds[0])
    this.sessions.close(...tabIds)
    const next = row?.pluginKey ? this.store.loopStore.createThread({ project, pluginKey: row.pluginKey }) : undefined
    // Held also when another tab still shows the old thread, so nothing goes out before the user goes on.
    if (row && next) { this.store.moveOwnQueue(row.id, next); this.store.setQueueHeldFor(next, true) }
    for (const tabId of tabIds) { this.store.bindThread(tabId, next); this.hooks.broadcast({ type: "session.history", tabId, items: [] }) }
  }
  private async rename(tabId: string, title: string) {
    const name = title.trim(); if (!name) throw new Error("A thread needs a name.")
    const { agent, project, row } = this.started(tabId)
    requireFeature(agent, "rename", "rename a thread")
    if (agent.threads.rename && row.nativeSessionId) await agent.threads.rename(project, row.nativeSessionId, name)
    this.store.loopStore.updateThreadById(row.id, { title: name })
    this.retitle(this.store.tabsShowing(row.id).map((t) => t.id), name)
    this.listsStale(project)
  }
  private retitle(tabIds: readonly string[], title: string) {
    for (const tabId of tabIds) { this.store.patchTab(tabId, { title }); this.hooks.broadcast({ type: "tab.title", tabId, title }) }
  }
  private async delete(tabId: string, sessionId?: string) {
    const { agent, project, row } = this.started(tabId)
    if (sessionId && this.store.loopStore.resolveThread(agent.id, sessionId)?.id !== row.id) throw new Error("This tab shows another thread now, so Comet deleted nothing.")
    requireFeature(agent, "delete", "delete a thread")
    const tabIds = [tabId, ...this.store.tabsShowing(row.id).flatMap((t) => (t.id === tabId ? [] : [t.id]))] as const
    this.startOver(tabIds); this.retitle(tabIds, NEW_THREAD_TITLE)
    await this.deleteWithTasks({ ...row, agent: agent.id, project })
  }
  // An agent refuses to delete a session it no longer has, and a slow one may never answer. Neither must keep the thread, so the rows go first.
  private async deleteWithTasks(row: MirroredThreadMeta) {
    const ls = this.store.loopStore
    this.hooks.delegations.closeUnder(row.id)
    const sessions = [...ls.tasksUnder(row.id), row].flatMap(({ agent, project, nativeSessionId: id }) => (agent && id ? [{ agent, project, id, ref: threadRef(agent, id) }] : []))
    // Without its row, a session its agent still lists would show as a thread, and a task's too.
    for (const { ref } of sessions) this.deleting.add(ref)
    ls.deleteById(row.id); this.listsStale(row.project)
    if (!sessions.length) return
    const results = await Promise.allSettled(sessions.map(async ({ agent, project, id, ref }) => {
      try { await this.hooks.agents.get(agent).threads.delete?.(project, id) } finally { this.deleting.delete(ref) }
    }))
    this.listsStale(row.project)
    const failed = results.find((result) => result.status === "rejected")
    if (failed) throw failed.reason
  }
  private async restoreBranch(tabId: string) {
    const project = this.store.projectOf(tabId), branch = this.store.threadRow(tabId)?.branch
    try {
      if (!branch) throw new Error("This thread has no branch to go back to.")
      for (const { tabId: other } of this.store.threadsIn(project)) if (other) this.sessions.requireIdle(other, "switch the branch")
      await git(project, ["switch", branch], { timeoutMs: CHECKOUT_TIMEOUT_MS })
    } finally { this.hooks.stale(project, "space") }
  }
  private started(tabId: string) {
    const row = this.store.threadRow(tabId), sessionId = row ? publicSessionId(row) : undefined
    if (!row || !sessionId) throw new Error("The thread has not started yet.")
    return { agent: this.hooks.agents.get(this.store.agentOf(tabId)), project: this.store.projectOf(tabId), row, sessionId }
  }
  private listsStale(project: string) {
    const main = mainCheckout(project)
    for (const dir of new Set([main, ...this.store.saved.tabs.map((t) => t.project).filter((d) => mainCheckout(d) === main)])) this.hooks.stale(dir, "threads")
  }
  private async requireSinceHandoff(tabId: string, messageId: string, action: string, readItems?: () => Promise<ThreadItem[]>) {
    const handoff = this.store.threadRow(tabId)?.handoff; if (!handoff) return
    const { agent, project, row } = this.started(tabId)
    const items = readItems ? await readItems() : await this.transcripts.readThread(row.id, agent.id, project, row.nativeSessionId)
    if (!items.some((i) => i.id === messageId)) throw new Error(`That message went to ${this.hooks.agents.get(this.transcripts.handoffSourceAgent(handoff)).name} before the thread was handed to ${agent.name}, so the thread can ${action} only from a message sent since.`)
  }

  private async fork(tabId: string, reply: Send, messageId?: string) {
    const { agent, project, row } = this.started(tabId)
    requireFeature(agent, "fork", "fork a thread")
    // The agent's copy holds the turns its own CLI added, so the mirror's copy must too.
    await this.sessions.catchUpThread(row)
    if (messageId) await this.requireSinceHandoff(tabId, messageId, "fork")
    const title = `${this.store.tab(tabId).title} (fork)`
    reply({ type: "thread.forked", tabId, agent: agent.id, threadId: await this.copy({ agent, project, row, title, forkedFrom: row.id }, messageId), title })
  }
  // The copy is a thread of its own. The task stays under the thread that delegated it, and only its agents write to it.
  private async forkTask(tabId: string, subagentId: string, reply: Send) {
    const { threadId, task: row } = this.sessions.taskOf(tabId, subagentId), { project, title } = row
    const agent = this.hooks.agents.get(row.agent!)
    requireFeature(agent, "fork", "fork a thread")
    // As in `fork`, and before the check, since the task may start again meanwhile.
    await this.sessions.catchUpThread(row)
    if (this.hooks.delegations.running(row.id)) throw new Error("This subagent is still working. Continue it in a new tab once it has ended.")
    if (!publicSessionId(row)) throw new Error("This subagent never started, so it has nothing to continue.")
    if (!isProjectFolder(project)) throw new Error(`This subagent cannot continue, since its folder ${project} is gone.`)
    // Its own row shows in no list, so the copy names the thread at the top.
    reply({ type: "thread.forked", tabId, agent: agent.id, threadId: await this.copy({ agent, project, row, title, forkedFrom: threadId }), title, project })
  }
  private async copy({ agent, project, row, title, forkedFrom }: { readonly agent: Driver; readonly project: string; readonly row: MirroredThreadMeta; readonly title: string; readonly forkedFrom: string }, messageId?: string): Promise<string> {
    const ls = this.store.loopStore
    let upTo = messageId
    if (!upTo && row.rewind) {
      const items = await this.transcripts.readThread(row.id, agent.id, project, row.nativeSessionId), cut = items.findIndex((i) => i.id === row.rewind!.from)
      upTo = (cut < 0 ? items : items.slice(0, cut)).findLast((i) => i.type === "user")?.id
    }
    let publicForkId: string
    if (agent.threads.fork && row.nativeSessionId) {
      publicForkId = await agent.threads.fork(project, row.nativeSessionId, { title, ...(upTo ? { messageId: upTo } : {}) })
      const forkId = ls.createThread({ project, agent: agent.id, nativeSessionId: publicForkId, title, branch: row.branch, forkedFrom, handoff: row.handoff })
      if (!upTo || ls.hasMessageById(row.id, upTo)) ls.copyItemsById(row.id, forkId, upTo)
    } else {
      await this.transcripts.readThread(row.id, agent.id, project, row.nativeSessionId)
      publicForkId = ls.createFork(row.id, { agent: agent.id, project, title, forkedFrom, upToMessageId: upTo, replayReason: "fork", handoff: row.handoff })
    }
    this.listsStale(project)
    return publicForkId
  }

  private async rewind(tabId: string, messageId: string, restoreFiles: boolean, reply: Send) {
    const { agent } = this.started(tabId)
    requireFeature(agent, "rewind", "rewind a thread")
    if (restoreFiles) requireFeature(agent, "restore-files", "restore the files a thread changed")
    this.sessions.requireIdle(tabId, "rewind the thread")
    const left = await this.sessions.pause(tabId, () => this.rewindPaused(tabId, messageId, restoreFiles, reply))
    if (!left) return
    const { row, emptied } = left, dropped = emptied ? this.deleteWithTasks(row) : row.nativeSessionId && agent.threads.delete?.(row.project, row.nativeSessionId)
    // The thread is already rewound, so a session its agent does not delete must not fail the request.
    await Promise.resolve(dropped).catch((e) => this.hooks.broadcast({ type: "error", message: "The thread is rewound, but Comet could not delete a session it left behind", detail: errorMessage(e) }))
  }

  /** Returns the row as it was before a rewind through the mirror, which leaves its session behind, and whether the thread is now empty. */
  private async rewindPaused(tabId: string, messageId: string, restoreFiles: boolean, reply: Send): Promise<{ readonly row: MirroredThreadMeta; readonly emptied: boolean } | undefined> {
    const ls = this.store.loopStore, { agent, project, row } = this.started(tabId), still = this.store.watch(tabId)
    const requireStill = () => { if (!still()) throw new Error("The thread left the tab before it was rewound.") }
    let cachedItems: ThreadItem[] | undefined
    const readItems = async () => (cachedItems ??= await this.transcripts.readThread(row.id, agent.id, project, row.nativeSessionId))
    await this.requireSinceHandoff(tabId, messageId, "rewind", readItems)
    if (row.movedAt) {
      const ids = (await readItems()).map((i) => i.id), moved = ids.indexOf(row.movedAt)
      if (moved >= 0 && ids.indexOf(messageId) <= moved) throw new Error("The thread moved into this worktree after that message, so it can rewind only to a message sent here.")
    }
    const nativeRewind = (!!agent.threads.rewind && !!row.nativeSessionId) || agent.features.includes("live-rewind")
    let cutIndex = -1
    if (!nativeRewind && (cutIndex = (await readItems()).findIndex((i) => i.id === messageId && i.type === "user")) < 0) throw new Error("Comet could not find that message in the thread's transcript.")
    if (restoreFiles) {
      const nativeRestore = agent.features.includes("native-restore-files")
      if (this.store.threadsIn(project).some((k) => k.tabId && k.threadId !== row.id && this.sessions.working(k.tabId))) throw new Error("Another tab in this checkout is working. Restoring files could undo its work. Wait for it to finish, or rewind without restoring files.")
      const items = await readItems(), from = items.findIndex((i) => i.id === messageId)
      if (from >= 0) {
        const sent = items[from]!, files = this.turns.changedByOthers(tabId, items.slice(from).flatMap((i) => (i.type === "user" ? [i.id] : [])), (sent.type === "user" && sent.at) || 0, !nativeRestore)
        if (files.length) throw new Error(`Another tab in this checkout changed ${listed(files)} since this message. Restoring files would undo its work. Rewind without restoring files instead.`)
      }
      requireStill()
      if (nativeRestore) await this.sessions.restoreFiles(tabId, messageId)
      else {
        const checkpoint = this.turns.checkpointBefore(tabId, messageId)
        if (!checkpoint) throw new Error("Comet has no Git checkpoint from before that message, so it cannot restore files. Rewind without restoring files instead.")
        const backup = await captureRestoreBackup(project)
        requireStill()
        await restoreCheckpoint(project, checkpoint)
        if (backup) this.hooks.broadcast({ type: "notice", message: `Saved pre-restore snapshot ${backup.slice(0, 8)} before restoring files. Undo with \`comet restore undo ${backup.slice(0, 8)}\`.` })
      }
      this.hooks.stale(project, "space")
    }
    requireStill()
    const inPlace = await this.sessions.rewindLive(tabId, messageId)
    if (!inPlace || inPlace.empty) this.sessions.endSession(tabId)
    const mirrorRewind = !inPlace && !(agent.threads.rewind && row.nativeSessionId)
    const rewound: Rewound = inPlace ?? (agent.threads.rewind && row.nativeSessionId ? await agent.threads.rewind(project, row.nativeSessionId, messageId) : { empty: !cachedItems!.slice(0, cutIndex).some((i) => i.type === "user") })
    const turnTo = await capture(project).catch((e) => { this.hooks.broadcast({ type: "error", message: "Comet could not record the files the thread was rewound to, so Review starts again from the next message", detail: errorMessage(e) }); return undefined })
    requireStill()
    ls.truncateFromById(row.id, messageId)
    if (mirrorRewind && !rewound.empty) ls.updateThreadById(row.id, { replayReason: "rewind" })
    const tabs = this.store.tabsShowing(row.id), thread = this.store.thread(tabId), threadStart = turnTo && thread.threadStart
    if (rewound.empty) {
      const h = row.handoff, needsRow = Boolean(thread.pluginKey || h || threadStart || turnTo || this.store.queue(tabId).messages.length)
      const next = needsRow ? ls.createThread({ project, ...(thread.pluginKey ? { pluginKey: thread.pluginKey } : {}), ...(threadStart ? { threadStart } : {}), ...(turnTo ? { turnTo } : {}), ...(h ? { handoff: handOffAgain(h), forkedFrom: row.forkedFrom } : {}) }) : undefined
      // The thread is back at its handoff, and so are the tasks it had then.
      if (h && next) ls.moveTasks(row.id, this.transcripts.resolveHandoffSource(h.from)?.id ?? next, { earlier: true })
      if (next) this.store.moveOwnQueue(row.id, next)
      for (const { id } of tabs) this.store.bindThread(id, next)
    } else this.store.updateThread(tabId, { threadStart, turnFrom: undefined, turnTo, rewind: rewound.resumeAt ? { at: rewound.resumeAt, from: messageId } : undefined, context: undefined })
    reply({ type: "thread.rewound", tabId, messageId })
    for (const { id } of tabs) if (this.store.findTab(id)) await this.tabs.reload(id, this.hooks.broadcast)
    return mirrorRewind ? { row, emptied: rewound.empty } : undefined
  }

  async list(project: string): Promise<ThreadSummary[]> {
    const ls = this.store.loopStore, folders = (await listWorktrees(project)).map((w) => w.path)
    if (!folders.length) folders.push(project)
    const realOf = memo(realPath), isFolder = memo(isProjectFolder), folderByReal = new Map<string, string>(), queryFolders = new Set<string>([project, realOf(project)])
    for (const f of folders) { const r = realOf(f); if (!folderByReal.has(r)) folderByReal.set(r, f); queryFolders.add(f); queryFolders.add(r) }
    const ours = (dir: string | undefined) => (dir ? folderByReal.get(realOf(dir)) : undefined), mirroredRows = ls.listInFolders([...queryFolders])
    const mirroredByRef = new Map(mirroredRows.flatMap((r) => { const pid = r.agent ? publicSessionId(r) : undefined; return pid ? [[threadRef(r.agent!, pid), r] as const] : [] }))
    const agents = this.hooks.agents.all(), found = new Map<string, ThreadSummary>()
    const byAgent = await Promise.all(agents.map(async (agent) => ({
      agent, lists: await Promise.all((agent.listsRepoThreads ? [folders[0]!] : folders).map(async (folder) => ({ folder, threads: await agent.threads.list(folder).catch(() => []) }))),
    })))
    const taskRefs = ls.taskNativeRefs()
    const native = byAgent.flatMap(({ agent, lists }) => lists.flatMap(({ folder, threads }) => threads.map((thread) => ({ agent, folder, thread, ref: threadRef(agent.id, thread.id) })))).filter(({ ref }) => !taskRefs.has(ref) && !this.deleting.has(ref))
    const elsewhere = ls.findByNatives(native.flatMap(({ agent, thread, ref }) => (mirroredByRef.has(ref) ? [] : [{ agent: agent.id, nativeSessionId: thread.id }])))
    for (const { agent, folder, thread: { dir, ...thread }, ref } of native) {
      if (found.has(ref)) continue
      const m = mirroredByRef.get(ref) ?? elsewhere.get(ref)
      const moved = m?.project && isFolder(m.project) ? m.project : undefined
      found.set(ref, { ...thread, agent: agent.id, project: moved ?? ours(dir) ?? folder, ...this.store.forkSource(m) })
    }
    const available = new Set(agents.map((a) => a.id))
    for (const row of mirroredRows) {
      const pid = row.agent && available.has(row.agent) ? publicSessionId(row) : undefined
      if (!pid || this.deleting.has(threadRef(row.agent!, pid))) continue
      const ref = threadRef(row.agent!, pid), source = this.store.forkSource(row), existing = found.get(ref)
      found.set(ref, existing
        ? { ...existing, updatedAt: Math.max(existing.updatedAt, row.updatedAt), ...(existing.title || !row.title ? {} : { title: row.title }), ...(existing.forkedFrom ? {} : source) }
        : { id: pid, title: row.title, updatedAt: row.updatedAt, agent: row.agent!, project: ours(row.project) ?? (isFolder(row.project) ? row.project : undefined) ?? ours(row.originProject) ?? folders[0]!, ...(row.branch ? { branch: row.branch } : {}), ...source })
    }
    return [...found.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }
}
