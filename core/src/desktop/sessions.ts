import { basename } from "node:path"
import type { TurnOutcome } from "@comet/plugin"
import { followUpFor, isSlashCommand, type AgentId, type CoreMessage, type FollowUp, type ImageAttachment, type ProjectPart, type RunSettings, type TabInfo, type ThreadEvent, type ThreadItem } from "@comet/protocol"
import { canSteer, type CallMeta, type Driver, type DriverSession, type Rewound } from "../engine/driver"
import { Receipts, type Receipted } from "../engine/receipts"
import type { Agents } from "../engine/registry"
import type { RequestItem } from "../engine/requests"
import type { LoopStore, MirroredThreadMeta } from "../engine/store"
import type { Delegations, Handoffs } from "../delegate/delegations"
import type { TaskNews } from "../delegate/news"
import { savedInFull, savedSubagents } from "../delegate/subagent"
import { withStopNote, type StopNote } from "../delegate/task"
import type { McpGateway } from "../engine/mcp/gateway"
import { mcpGatewayTools } from "../engine/mcp/meta-tools"
import { continuationPrompt, handoffPrompt, isTaskMessage, stripResentWrappers, unwrapUserItem } from "../engine/handoff"
import { errorMessage } from "../platform/errors"
import type { Handlers, Send } from "../platform/handlers"
import { checkImages } from "../platform/images"
import type { KeyedThread } from "../plugins/plugins"
import { isProjectFolder } from "../engine/project/project-path"
import { moveTools } from "../engine/git/move-tool"
import type { SessionTools, ToolSessions } from "../engine/mcp/sessions"
import type { ToolGroup } from "../engine/mcp/tool"
import { SHOW_TOOLS } from "../visuals/show"
import { createWorktree } from "../engine/git/worktrees"
import { isInside, mainCheckout, matchingFolder, samePath } from "../platform/checkouts"
import { DeltaCoalescer } from "./coalescer"
import { LiveState } from "./live-state"
import { notifyTools } from "./notify"
import type { Notice, NoticeKind } from "./push"
import { SubagentList } from "./subagent-list"
import { handOffAgain, refAgent, refSession, sameRunSettings, type WaitingMessage } from "./state"
import { publicSessionId, tasksFrom, type Store } from "./store"
import type { Transcripts } from "./transcripts"
import { TurnWatch } from "./turn"
import { reviewFolderFor, type Turns } from "./turns"
import { viewPaneTools } from "./view-pane"

/** The one open session of a thread, which every tab that shows the thread shares. */
interface Live {
  readonly threadId: string; readonly project: string; readonly pluginKey?: string; readonly agent: AgentId; readonly session: DriverSession; readonly handoffs: Handoffs
  readonly tools: SessionTools; readonly liveState: LiveState; readonly receipts: Receipts<Sent>; move?: string; closing?: boolean
  /** What the session runs with. Two tabs that show its thread may be set differently. */
  settings: RunSettings
  /** The last tab that showed the thread, for the news of a turn that ends while none does. */
  lastTab: string
  /** Whether the agent sent the user its one message since the last message it got. */
  notified?: boolean
}
/** `newsId` is set on news of a task, so it goes back to the queue under its own id. */
interface Sent extends Receipted { readonly newsId?: string | undefined }
interface Message { readonly text: string; readonly images?: readonly ImageAttachment[]; readonly id?: string; readonly newWorktree?: boolean; readonly clientId?: string }
interface Starting extends Message { newWorktree?: boolean; settled?: "removed" | "returned"; readonly pause?: true; catchingUp?: boolean }
class Unsent extends Error { constructor(override readonly cause: unknown, readonly settled?: "waits" | Starting["settled"]) { super(errorMessage(cause)) } }
export interface SessionHooks {
  readonly broadcast: Send; readonly agents: Pick<Agents, "get" | "all"> & { readonly store?: LoopStore }
  readonly delegations: Pick<Delegations, "open" | "closeUnder" | "workingIn" | "closeIn" | "running">; readonly tools: Pick<ToolSessions, "open">; readonly mcpGateway?: McpGateway
  readonly stale: (project: string, part: ProjectPart) => void; readonly turnEnded: (tabId: string, threadKey: string, outcome: TurnOutcome) => void
  readonly projectClosed?: (project: string) => void
  readonly onActiveTurnsChanged?: () => void
  readonly onNoticesChanged?: () => void
  readonly now?: () => number
}

const THREAD_GONE = new Error("The message was not sent, since its thread left the tab first.")
const movable = (agent: Driver, key: string | undefined) => !!agent.movesThreads && !key
// A task handed off from the session runs on after its call returns, and closing the session stops it.
const busy = (live: Live) => live.session.busy || live.handoffs.running()
const shut = (live: Live) => { live.closing = true; live.session.close(); live.receipts.clear(); live.handoffs.close(); live.tools.close() }

const TURN_NOTICE_MS = 5 * 60_000
const NO_SUBAGENT = "Comet could not find that subagent in this thread."

export class Sessions {
  // By thread id. A session goes on while no tab shows its thread, until its turn and its tasks have ended.
  private readonly sessions = new Map<string, Live>()
  // By tab id.
  private readonly starting = new Map<string, Starting>()
  // By the id of the thread checked. `free` settles once a message need not wait for the rest.
  private readonly catchingUp = new Map<string, { readonly done: Promise<void>; readonly free: Promise<void> }>()
  // How the last turn of each thread ended, or the last message its agent sent the user, by thread id. An entry outlives its session, which may close right after the turn.
  private readonly turnNotices = new Map<string, { readonly kind: "failed" | "finished" | "message"; readonly at: number; readonly message?: string }>()
  private readonly coalescer: DeltaCoalescer
  private lastActiveTurns = 0

  readonly handlers: Handlers<
    "tab.move" | "session.send" | "session.interrupt" | "session.forceStop" | "queue.send" | "queue.remove" | "queue.resume" | "tasks.stop" | "subagent.load" | "permission.answer" | "question.answer"
  > = {
    "tab.move": ({ tabId, project }) => { this.requireUnstarted(tabId); this.endSession(tabId); this.store.moveTab(tabId, project) },
    "session.send": ({ tabId, text, images = [], followUp, newWorktree = false, clientId }, reply) => {
      const normalized = typeof clientId === "string" && clientId.length > 0 ? clientId : undefined
      return this.sendTyped(tabId, { text, images, ...(normalized ? { clientId: normalized } : {}) }, { followUp, newWorktree }, reply)
    },
    "session.interrupt": ({ tabId }) => { const l = this.liveOf(tabId); if (!l) return; l.handoffs.stop(l.session.busy); this.syncCanStop(l); return l.session.interrupt() },
    "session.forceStop": ({ tabId }) => { const l = this.liveOf(tabId); if (l?.session.forceStop()) this.close(...this.store.tabsShowing(l.threadId).map((t) => t.id)) },
    "queue.send": ({ tabId, id }) => this.sendQueued(tabId, id),
    "queue.remove": ({ tabId, id }, reply) => this.removeQueued(tabId, id, reply),
    "queue.resume": ({ tabId }) => { this.store.setQueueHeld(tabId, false); this.sendNextQueued(tabId); this.hooks.onNoticesChanged?.() },
    "tasks.stop": async ({ tabId, ids }) => { const l = this.liveOf(tabId); if (!l) return; const rest = ids.filter((id) => !l.handoffs.stopTask(id)); this.syncCanStop(l); if (rest.length) await l.session.stopTasks?.(rest) },
    "subagent.load": ({ tabId, id }, reply) => {
      const threadId = this.store.threadIdOf(tabId), subagent = this.liveOf(tabId)?.liveState.subagents.get(id) ?? (threadId && this.savedInFull(threadId, [id])[0])
      if (!subagent) throw new Error(NO_SUBAGENT)
      reply({ type: "subagent.loaded", tabId, subagent })
    },
    "permission.answer": ({ tabId, requestId, answer }) => { const l = this.liveOf(tabId); if (l && !l.handoffs.answerPermission(requestId, answer)) l.session.answerPermission(requestId, answer) },
    "question.answer": ({ tabId, requestId, answers }) => { const l = this.liveOf(tabId); if (l && !l.handoffs.answerQuestion(requestId, answers)) l.session.answerQuestion(requestId, answers) },
  }

  constructor(private readonly store: Store, private readonly turns: Turns, private readonly transcripts: Transcripts, private readonly hooks: SessionHooks & { readonly reload: (tabId: string) => Promise<void> }) {
    this.coalescer = new DeltaCoalescer((tabId, event) => this.hooks.broadcast({ type: "session.event", tabId, event }), 12, (tabId) => this.store.frontTab()?.id === tabId)
  }

  private liveOf(tabId: string): Live | undefined { const id = this.store.threadIdOf(tabId); return id ? this.sessions.get(id) : undefined }
  /** The message on its way to the tab's thread, from any tab that shows it. */
  private startingOf(tabId: string): Starting | undefined {
    const own = this.starting.get(tabId), id = own ? undefined : this.store.threadIdOf(tabId)
    return own ?? (id ? this.store.tabsShowing(id).map((t) => this.starting.get(t.id)).find(Boolean) : undefined)
  }
  private push(threadId: string, events: readonly ThreadEvent[]) { for (const { id } of this.store.tabsShowing(threadId)) for (const event of events) this.coalescer.push(id, event) }
  private take(live: Live, event: ThreadEvent) {
    const told = live.liveState.take(event)
    if (this.sessions.get(live.threadId) === live) this.push(live.threadId, told)
    if (event.kind === "subagent" || event.kind === "subagent.meta" || (event.kind === "item" && (event.item.type === "permission" || event.item.type === "question"))) this.hooks.onNoticesChanged?.()
  }

  flush(tabId: string) { this.coalescer.flush(tabId) }
  hasLive(tabId: string) { return !!this.liveOf(tabId)?.liveState.active }
  liveItemIds(tabId: string): ReadonlySet<string> { return this.liveOf(tabId)?.liveState.itemIds() ?? new Set() }
  // Deltas still in the coalescer would reach a client twice: once in the merged items and again when they flush.
  mergeLiveItems(tabId: string, persisted: readonly ThreadItem[]): ThreadItem[] { this.flush(tabId); return this.liveOf(tabId)?.liveState.mergeItems(persisted) ?? [...persisted] }
  /** The row whose tasks a thread takes once its next agent takes over, so one that goes back first still has them. A thread still open in another tab keeps them. */
  private takesFrom(threadId: string) { const row = this.store.loopStore.getThreadById(threadId), from = row && tasksFrom(row); return from && !this.sessions.has(from) ? from : undefined }
  private taskOwners(threadId: string) { return [this.takesFrom(threadId) ?? [], threadId].flat() }
  /** A task under the tab's thread, at any depth. */
  taskOf(tabId: string, id: string) {
    const threadId = this.store.threadIdOf(tabId), task = threadId && this.taskOwners(threadId).flatMap((owner) => this.store.loopStore.tasksUnder(owner)).find((row) => row.id === id)
    if (!threadId || !task) throw new Error(NO_SUBAGENT)
    return { threadId, task }
  }
  private savedInFull(threadId: string, ids: readonly string[]) { return this.taskOwners(threadId).flatMap((owner) => savedInFull(this.store.loopStore, owner, ids)) }
  private savedList(threadId: string) { return new SubagentList(this.taskOwners(threadId).flatMap((owner) => savedSubagents(this.store.loopStore, owner)), (ids) => this.savedInFull(threadId, ids)) }
  // Sends the session's state that no item carries, and the record of earlier turns also when no session is open. A client drops that state with every `session.history`, so each one
  // sent for a tab that may have a live session is followed by this.
  catchUp(tabId: string, send: Send, includeRequests = false) {
    const l = this.liveOf(tabId), threadId = this.store.threadIdOf(tabId)
    const events = l ? l.liveState.catchUpEvents(l.handoffs.pending(), includeRequests) : threadId ? this.savedList(threadId).catchUpEvents() : []
    for (const event of events) send({ type: "session.event", tabId, event })
    if (l?.move) send({ type: "tab.moving", tabId, project: l.move })
  }
  /** The thread whose agent has the tab's turns. A thread that waits for its next agent has none of its own yet. */
  private nativeRow(tabId: string) { const row = this.store.threadRow(tabId); return row?.handoff && !publicSessionId(row) ? this.transcripts.resolveHandoffSource(row.handoff.from) : row }
  private atRest(threadId: string) {
    const live = this.sessions.get(threadId)
    if (live ? live.session.busy || live.move || live.liveState.working || !live.handoffs.idle() : this.hooks.delegations.running(threadId)) return false
    // A message that waits for the check itself has started nothing yet.
    return this.store.tabsShowing(threadId).every(({ id }) => { const starting = this.starting.get(id); return !starting || starting.catchingUp })
  }
  /** Takes in the turns the agent's own CLI added to the tab's thread. An open session does not know of them, so it ends, and the next one reads them from disk. */
  catchUpWithAgent(tabId: string): Promise<void> { const row = this.nativeRow(tabId); return row ? this.catchUpThread(row) : Promise.resolve() }
  catchUpThread(row: MirroredThreadMeta): Promise<void> { return this.checkThread(row, true).done }
  /** The same before a message goes out. It waits once for each state of the agent's record, so a check that keeps running out of time cannot hold up every message. */
  private async catchUpToSend(tabId: string) {
    const row = this.nativeRow(tabId)
    if (!row) return
    const { done, free } = this.checkThread(row, false)
    await Promise.race([done, free])
    this.transcripts.waited(row.id)
  }
  private checkThread(row: MirroredThreadMeta, triesAgain: boolean) {
    const running = this.catchingUp.get(row.id)
    if (running) return running
    const { promise: free, resolve } = Promise.withResolvers<void>()
    const done = this.transcripts.catchUp(row, () => this.atRest(row.id), () => { resolve(); return triesAgain }).then(async (added) => {
      if (!added) return
      if (this.atRest(row.id)) this.end(this.sessions.get(row.id))
      await Promise.all(this.store.saved.tabs.flatMap(({ id }) => (this.nativeRow(id)?.id === row.id ? [this.hooks.reload(id)] : [])))
    }).finally(() => this.catchingUp.delete(row.id))
    const check = { done, free }
    this.catchingUp.set(row.id, check)
    return check
  }
  // Tells when a task starts or ends between turns. A turn's own status carries the rest. A session that closes in a
  // turn may no longer be busy, and must not read as a turn that ended.
  private syncCanStop(live: Live) {
    const canStop = busy(live)
    if (live.liveState.busy || live.liveState.canStop === canStop) return
    this.take(live, { kind: "status", busy: false, canStop })
  }
  movingTo(tabId: string) { return this.liveOf(tabId)?.move }
  working(tabId: string) { const l = this.liveOf(tabId); return (!!l && busy(l)) || !!this.startingOf(tabId) }
  requireIdle(tabId: string, action: string) {
    if (!this.working(tabId)) return
    if (this.startingOf(tabId) || this.liveOf(tabId)?.session.busy) throw new Error(`Stop ${this.agent(tabId).name} before you ${action}.`)
    throw new Error(`Wait for the subagents this thread started, or stop them, before you ${action}.`)
  }
  restoreFiles(tabId: string, messageId: string) { return this.live(this.store.tab(tabId)).session.restoreFiles!(messageId) }
  rewindLive(tabId: string, messageId: string): Promise<Rewound> | undefined { const l = this.liveOf(tabId); return l && this.agent(tabId).features.includes("live-rewind") ? l.session.rewind!(messageId) : undefined }
  /** Lets the tabs go. A thread that none but them shows ends its session and holds its queue. */
  close(...tabIds: string[]) {
    const threadIds = new Set(tabIds.flatMap((id) => this.store.threadIdOf(id) ?? []))
    const shown = [...threadIds].filter((id) => this.store.tabsShowing(id).some((t) => !tabIds.includes(t.id)))
    for (const id of threadIds) if (!shown.includes(id)) this.end(this.sessions.get(id))
    for (const id of tabIds) { this.coalescer.drop(id); this.starting.delete(id) }
    this.notifyActiveTurns()
    for (const id of threadIds) if (!shown.includes(id)) this.store.setQueueHeldFor(id, true)
    // What waited for a message that a closed tab was sending goes out from another tab.
    for (const id of shown) { const other = this.store.tabsShowing(id).find((t) => !tabIds.includes(t.id))!; this.sendNextQueued(other.id) }
  }
  /** Ends the session of the tab's thread, unless another tab shows the thread. */
  closeSession(tabId: string) {
    const live = this.liveOf(tabId)
    if (live && this.store.shownElsewhere(live.threadId, tabId)) this.coalescer.flush(tabId); else this.endSession(tabId)
  }
  /** Ends the session of the tab's thread, also for the other tabs that show it. */
  endSession(tabId: string) { this.coalescer.flush(tabId); this.end(this.liveOf(tabId)) }
  /** Lets the tab go before its worktree does. A session that works in the worktree ends, also for the tabs in other folders that show its thread. What waits there waits for the user. */
  closeWorktreeTab(tabId: string, root: string) {
    const live = this.liveOf(tabId)
    // An agent already works in the folder its thread is to move to.
    if (live && (isInside(root, live.project) || (live.move && isInside(root, live.move)))) { this.store.setQueueHeldFor(live.threadId, true); this.end(live) }
    this.close(tabId)
  }
  private end(live: Live | undefined) {
    if (!live || live.closing) return
    for (const { id } of this.store.tabsShowing(live.threadId)) this.coalescer.flush(id)
    this.setMove(live, undefined); shut(live)
    // No new turn of this session comes to clear the list a client still shows.
    this.push(live.threadId, live.liveState.subagents.clear())
    this.sessions.delete(live.threadId)
    this.releaseProjectIfUnused(live.project); this.notifyActiveTurns(); this.hooks.onNoticesChanged?.()
  }
  closeAll() {
    this.coalescer.close(); this.starting.clear()
    for (const l of this.sessions.values()) shut(l)
    this.notifyActiveTurns()
  }
  // A message still starting or a session with running subagents counts as active, so a drain waits for them.
  // Long-lived background shell tasks do not block an idle drain indefinitely.
  activeTurnCount(): number {
    const running = new Set<DriverSession>()
    for (const l of this.sessions.values()) if (l.session.busy || l.liveState.subagents.running) running.add(l.session)
    let starting = 0
    for (const [tabId, entry] of this.starting) {
      const live = this.liveOf(tabId)
      if (!entry.pause && !(live && running.has(live.session))) starting++
    }
    return running.size + starting
  }
  private notifyActiveTurns() {
    const count = this.activeTurnCount()
    if (count === this.lastActiveTurns) return
    this.lastActiveTurns = count
    this.hooks.onActiveTurnsChanged?.()
    this.hooks.onNoticesChanged?.()
  }
  /** What the user may need to hear of, for each thread that a tab shows. */
  notices(): Notice[] {
    const now = this.now()
    for (const [threadId, { at }] of this.turnNotices) if (now - at >= TURN_NOTICE_MS) this.turnNotices.delete(threadId)
    return [...new Set(Object.values(this.store.saved.tabThreads))].flatMap((threadId) => {
      const tab = this.store.primaryTab(threadId), live = this.sessions.get(threadId), entry = this.turnNotices.get(threadId)
      if (!tab) return []
      const notice = (id: string, kind: NoticeKind, due: boolean): Notice => ({ id, tabId: tab.id, kind, thread: tab.title, project: basename(mainCheckout(tab.project)), due })
      const ask = ({ id, type }: RequestItem, due: boolean) => notice(id, type === "permission" ? "approval" : "question", due)
      const goesOn = !live?.liveState.isStopping, quiet = goesOn && !live?.session.busy && !this.startingOf(tab.id), queued = () => !!this.store.nextQueued(tab.id)
      const tasks = live?.handoffs.pending() ?? [], own = live?.liveState.openRequests.filter(({ id }) => !tasks.some((asked) => asked.id === id)) ?? []
      return [
        ...own.map((asked) => ask(asked, goesOn)),
        // The thread's agent hears of a task's question first, and may answer it in a turn.
        ...tasks.map((asked) => ask(asked, asked.type === "permission" ? goesOn : quiet && !queued())),
        // A failed turn holds the queue, but only after its end has already asked whether to keep the Mac awake.
        ...(entry ? [entry.message !== undefined ? { ...notice(`${threadId}:${entry.at}`, entry.kind, goesOn), message: entry.message }
          : notice(`${threadId}:${entry.at}`, entry.kind, quiet && !live?.handoffs.running() && !live?.liveState.subagents.running && (entry.kind === "failed" || !queued()))] : []),
      ]
    })
  }
  private now() { return (this.hooks.now ?? Date.now)() }
  private agent(tabId: string): Driver { return this.hooks.agents.get(this.store.agentOf(tabId)) }
  releaseProjectIfUnused(project: string) {
    if (!this.store.saved.tabs.some((t) => t.project === project) && ![...this.sessions.values()].some((l) => l.project === project)) this.hooks.projectClosed?.(project)
  }
  private closeIfUnshown(live: Live) { if (!busy(live) && !this.store.tabsShowing(live.threadId).length) this.end(live) }
  /** Refuses while a thread or a subagent of a thread that the tab does not show works in the worktree or is about to. */
  requireFree(tabId: string, root: string) {
    const own = this.store.threadIdOf(tabId), then = "Wait for it to finish or stop it, then remove the worktree."
    // The tab's own thread goes with the worktree, and so does a plugin's that no tab shows. Their tasks go too.
    const titleOf = (threadId: string) => (threadId === own ? undefined : this.store.primaryTab(threadId)?.title)
    for (const task of this.hooks.delegations.workingIn(root)) {
      const title = titleOf(task.threadId)
      if (title !== undefined) throw new Error(`The subagent “${task.title}” of the thread “${title}” still works in this worktree. ${then}`)
    }
    for (const l of this.sessions.values()) {
      const title = titleOf(l.threadId)
      if (title === undefined) continue
      if (l.move && isInside(root, l.move)) throw new Error(`The thread “${title}” is about to move into this worktree. ${then}`)
      if ((busy(l) || l.liveState.subagents.running) && isInside(root, l.project)) throw new Error(`The thread “${title}” still works in this worktree. ${then}`)
    }
  }
  /** Ends every session and task that is left in the worktree. */
  closeIn(root: string) { for (const l of [...this.sessions.values()]) if (isInside(root, l.project)) this.end(l); this.hooks.delegations.closeIn(root) }
  private started(tabId: string) { const r = this.store.threadRow(tabId); return !!(r && (publicSessionId(r) || r.handoff)) || !!this.liveOf(tabId)?.session.busy }
  private requireWorktreeAhead(tabId: string) { if (this.started(tabId)) throw new Error("The message was to start a thread in a new worktree, but the tab’s thread has already started. Edit the message to send it here.") }
  private requireUnstarted(tabId: string) {
    this.store.tab(tabId)
    if (this.store.threadKeyOf(tabId)) throw new Error("A plugin's thread stays in the folder its key belongs to.")
    if (this.started(tabId) || this.startingOf(tabId)) throw new Error("A tab can change its project only before its thread starts.")
  }

  private async sendTyped(tabId: string, message: Message, { followUp, newWorktree }: { followUp?: FollowUp; newWorktree: boolean }, reply: Send) {
    const images = message.images ?? [], before = this.store.findTab(tabId)?.project
    const giveBack = (why: unknown, settled?: Unsent["settled"]) => {
      if (settled === "removed" || settled === "returned") throw why
      if (!settled) reply({ type: "session.unsent", tabId, text: message.text, images, newWorktree: newWorktree && this.store.findTab(tabId)?.project === before, ...(message.clientId ? { clientId: message.clientId } : {}) })
      else if (newWorktree) reply({ type: "worktree.waitEnded", tabId, again: false })
      throw why
    }
    try { checkImages(images); if (newWorktree && !this.startingOf(tabId)) this.requireUnstarted(tabId) } catch (e) { giveBack(e) }
    await this.send(tabId, message, followUp, newWorktree).catch((e) => { if (e instanceof Unsent) giveBack(e.cause, e.settled); throw e })
  }

  private async send(tabId: string, message: Message, followUp: FollowUp = "steer", newWorktree = false) {
    const running = this.liveOf(tabId)?.session, starting = this.startingOf(tabId)
    if (running?.busy && followUpFor(message.text, followUp) === "steer" && canSteer(this.agent(tabId), running)) return running.steer!(message.text, message.images, message.clientId)
    if (running?.busy || starting) return void this.store.addQueue(tabId, message.text, message.images ?? [], !!starting?.newWorktree, false, message.clientId)
    if (!newWorktree) return this.start(tabId, message)
    const queued = this.store.addQueue(tabId, message.text, message.images ?? [], true, true, message.clientId)
    await this.start(tabId, queued).catch((e) => { if (e instanceof Unsent && !e.settled) this.store.removeQueue(tabId, queued.id); throw e })
  }

  private async start(tabId: string, message: Message) {
    const still = this.store.watch(tabId), from = this.store.threadIdOf(tabId), starting: Starting = { ...message }, current = () => still() && this.starting.get(tabId) === starting
    let handed = false
    try {
      const { project } = this.store.tab(tabId)
      if (!isProjectFolder(project)) throw new Error(`The message was not sent, since the tab’s folder ${project} is gone. Open the project again where it is now.`)
      if (starting.newWorktree) this.requireWorktreeAhead(tabId)
      this.starting.set(tabId, starting)
      this.notifyActiveTurns()
      if (starting.newWorktree) {
        const folder = await createWorktree(project, starting.text, (detail) => this.hooks.broadcast({ type: "error", message: "The worktree was made, but the repo’s post-checkout hook failed in it", detail }))
        if (!current()) throw new Error(`The message was not sent, since ${starting.settled === "removed" ? "you removed it" : "its thread left the tab first"}. The worktree made for it stays, at ${folder}.`)
        this.endSession(tabId); this.store.moveTab(tabId, folder)
        this.store.loopStore.clearQueueWorktreeFlag(this.store.ensureThreadId(tabId))
        starting.newWorktree = false
      }
      if (current()) await this.turns.begin(tabId)
      if (current()) { starting.catchingUp = true; await this.catchUpToSend(tabId); starting.catchingUp = false }
      const inContext = current() ? await this.withContext(tabId, starting.text) : starting.text
      if (!current()) throw THREAD_GONE
      const { id, text, images = [], clientId } = starting
      if (id && !this.store.keepsQueued(tabId, id)) { this.starting.delete(tabId); this.notifyActiveTurns(); return this.sendNextQueued(tabId) }
      if (this.liveOf(tabId)?.session.busy) return void (id || this.store.addQueue(tabId, text, images, false, false, clientId))
      const tab = this.store.tab(tabId), live = this.live(tab)
      // A session another tab opened runs as that tab was set. A message typed here takes this tab's settings. A queued one may come from any
      // tab, so it changes none. A tab may name another agent than its running thread has.
      if (!id && tab.agent === live.agent && !sameRunSettings(tab, live.settings)) this.configure(tab)
      const note = live.handoffs.stopNote()
      handed = true
      if (id) this.store.removeQueue(tabId, id)
      this.deliver(live, "send", { id, text, images, clientId }, inContext, note)
      void this.turns.recordBranch(live.threadId, live.project, () => this.sessions.get(live.threadId) === live)
    } catch (error) {
      if (still() && !starting.settled) this.store.setQueueHeld(tabId, true)
      // A cleared plugin thread passes its messages on to the tab's next thread. Else they stay in the thread the tab left.
      const waits = !current() && !!starting.id && (this.store.keepsQueued(tabId, starting.id) || (!!from && this.store.loopStore.hasQueueItem(from, starting.id)))
      throw handed ? error : new Unsent(error, starting.settled ?? (waits ? "waits" : undefined))
    } finally { if (this.starting.get(tabId) === starting) { this.starting.delete(tabId); this.notifyActiveTurns() } }
  }

  /** Gives the message to the agent as `inContext`, after the note. */
  private deliver(live: Live, how: "send" | "steer", { id, text, images, clientId }: Message, inContext = text, note?: StopNote) {
    const newsId = isTaskMessage(text) ? id : undefined
    const { text: prompt, told } = withStopNote({ text: inContext, told: newsId ? (reached) => live.handoffs.told(newsId, reached) : undefined }, note)
    live.receipts.deliver(prompt, { newsId, told }, () => live.session[how]!(prompt, images, clientId))
  }

  private async withContext(tabId: string, text: string) {
    // Control commands (/compact, /clear) must stay at column 0.
    if (isSlashCommand(text)) return text
    const row = this.store.threadRow(tabId)
    if (row?.handoff && !publicSessionId(row)) return handoffPrompt(await this.transcripts.handedOver(tabId), this.hooks.agents.get(this.transcripts.handoffSourceAgent(row.handoff)).name, text)
    return row?.replayReason ? continuationPrompt(await this.transcripts.read(tabId), row.replayReason, text) : text
  }

  async pause<T>(tabId: string, work: () => Promise<T>): Promise<T> {
    const pause: Starting = { text: "", pause: true }; this.starting.set(tabId, pause)
    try { return await work() } finally { if (this.starting.get(tabId) === pause) this.starting.delete(tabId); this.sendNextQueued(tabId) }
  }

  private async sendQueued(tabId: string, id: string) {
    const queued = this.store.queue(tabId).messages.find((m) => m.id === id)
    if (!queued || this.startingOf(tabId)) return
    if (queued.newWorktree) this.requireWorktreeAhead(tabId)
    const live = this.liveOf(tabId)
    if (!live?.session.busy) return this.start(tabId, queued).catch((e) => Promise.reject(e instanceof Unsent ? e.cause : e))
    if (canSteer(this.agent(tabId), live.session)) { this.deliver(live, "steer", queued); this.store.removeQueue(tabId, id) }
  }
  private removeQueued(tabId: string, id: string, reply: Send) {
    const removed = this.store.queue(tabId).messages.find((m) => m.id === id), starting = this.startingOf(tabId), going = starting?.id === id
    this.store.removeQueue(tabId, id)
    if (!removed?.newWorktree || (starting?.newWorktree && !going)) { this.hooks.onNoticesChanged?.(); return }
    reply({ type: "worktree.waitEnded", tabId, again: true })
    if (going) { starting.settled = "removed"; for (const [tab, entry] of this.starting) if (entry === starting) this.starting.delete(tab); this.notifyActiveTurns(); this.sendNextQueued(tabId) }
    this.hooks.onNoticesChanged?.()
  }
  private sendNextQueued(tabId: string) {
    if (this.startingOf(tabId) || this.liveOf(tabId)?.session.busy) return
    const next = this.store.nextQueued(tabId)
    if (next) this.start(tabId, next).catch((e) => this.hooks.broadcast({ type: "error", message: "Comet could not send a queued message", detail: errorMessage(e) }))
    else this.hooks.onNoticesChanged?.()
  }

  leaveAgent(tabId: string, left: TabInfo) {
    const live = this.liveOf(tabId), ls = this.store.loopStore
    if (live && !busy(live) && live.agent !== this.store.agentOf(tabId)) this.endSession(tabId)
    const row = this.store.threadRow(tabId), sessionId = row ? publicSessionId(row) : undefined, agent = row?.agent ?? left.agent
    if ((live && busy(live)) || this.startingOf(tabId)) return void (sessionId && this.hooks.broadcast({ type: "thread.session", tabId, sessionId, agent }))
    if (sessionId && row && agent === left.agent) {
      this.closeSession(tabId)
      this.handOver(tabId, row.id, ls.createThread({
        project: this.store.projectOf(tabId), branch: row.branch, pluginKey: row.pluginKey, threadStart: row.threadStart, turnFrom: row.turnFrom, turnTo: row.turnTo,
        handoff: { from: row.id, fromModel: left.model, ...(row.rewind ? { rewind: row.rewind } : {}) },
      }))
    } else if (row?.handoff && !sessionId) {
      const h = row.handoff, source = this.transcripts.resolveHandoffSource(h.from), sourceAgent = source?.agent ?? refAgent(h.from)
      if (sourceAgent === this.store.tab(tabId).agent) {
        const targetId = source?.id ?? ls.ensureByNative(sourceAgent, refSession(h.from), this.store.projectOf(tabId))
        if (h.rewind) ls.updateThreadById(targetId, { rewind: h.rewind })
        this.handOver(tabId, row.id, targetId)
        if (row.id !== targetId && !this.store.tabsShowing(row.id).length) { ls.moveTasks(row.id, targetId); ls.deleteById(row.id) }
      }
    } else return
    void this.showAgain(tabId)
  }
  /** Puts the tab on the next row of its thread. The queue goes along, unless another tab still shows the row the tab leaves. */
  private handOver(tabId: string, from: string, to: string) {
    if (!this.store.shownElsewhere(from, tabId)) this.store.loopStore.moveQueue(from, to)
    this.store.bindThread(tabId, to)
  }
  private failed = (message: string) => (e: unknown) => this.hooks.broadcast({ type: "error", message, detail: errorMessage(e) })
  private followMode(live: Live) { live.handoffs.followMode().catch(this.failed("Comet could not change how the thread’s subagents run")) }
  configure(tab: TabInfo) {
    const live = this.liveOf(tab.id)
    if (live) {
      live.settings = tab
      live.session.configure(tab).catch(this.failed("Comet could not change how the thread runs"))
      this.followMode(live)
    }
    const row = this.store.threadRow(tab.id)
    if (row?.handoff && !publicSessionId(row)) void this.showAgain(tab.id)
  }
  private async showAgain(tabId: string) { await this.transcripts.show(tabId, this.hooks.broadcast, (items) => this.mergeLiveItems(tabId, items)); this.catchUp(tabId, this.hooks.broadcast) }

  async openKey(tabId: string, { key, title, prompt }: KeyedThread) {
    const leaving = this.store.threadRow(tabId)
    if (leaving?.pluginKey === key) return
    const { project } = this.store.tab(tabId), starting = this.starting.get(tabId), left = this.liveOf(tabId), ls = this.store.loopStore
    this.starting.delete(tabId)
    this.notifyActiveTurns()
    if (left && busy(left) && leaving?.pluginKey) { left.lastTab = tabId; this.coalescer.flush(tabId) } else this.closeSession(tabId)
    if (leaving?.pluginKey) ls.setKeyedThread(project, leaving.pluginKey, leaving.id)
    const waited = leaving && !leaving.pluginKey && !this.store.shownElsewhere(leaving.id, tabId) ? this.store.queue(tabId).messages : []
    const shownIn = this.store.findTabShowingKey(project, key)
    this.store.bindThread(tabId, ls.takeKeyedThread(project, key)?.id ?? (shownIn ? this.store.threadIdOf(shownIn.id) : undefined) ?? ls.createThread({ project, pluginKey: key }))
    if (leaving && waited.length) this.returnToComposer(tabId, leaving, waited, starting)
    // What waited for a message this tab was sending goes out from another tab.
    if (leaving) this.sendNextFor(leaving.id)
    const still = this.store.watch(tabId)
    if (title) this.hooks.broadcast({ type: "tab.title", tabId, title })
    const items = await this.transcripts.read(tabId)
    if (!still()) return
    const merged = this.mergeLiveItems(tabId, items), running = this.liveOf(tabId)?.session.busy ?? false, working = this.working(tabId)
    this.hooks.broadcast(this.transcripts.message(tabId, running && merged.at(-1)?.type === "result" ? merged.slice(0, -1) : merged))
    this.catchUp(tabId, this.hooks.broadcast)
    this.transcripts.fillContext(tabId); void this.catchUpWithAgent(tabId)
    if (!running) this.sendNextQueued(tabId)
    if (!working && !this.store.thread(tabId).sessionId && prompt) await this.send(tabId, { text: prompt }).catch((e) => { if (!(e instanceof Unsent && e.cause === THREAD_GONE)) throw e })
  }

  /** Gives the user back what waited in a thread that no tab shows any more. Reports of its tasks stay there. */
  private returnToComposer(tabId: string, left: MirroredThreadMeta, waited: readonly WaitingMessage[], starting: Starting | undefined) {
    const own = waited.filter((m) => !isTaskMessage(m.text))
    if (starting && own.some((m) => m.id === starting.id)) starting.settled = "returned"
    for (const { text, images = [], clientId } of own.toReversed()) this.hooks.broadcast({ type: "session.unsent", tabId, text, images, newWorktree: false, ...(clientId ? { clientId } : {}) })
    this.store.setQueueFor(left.id, waited.filter((m) => !own.includes(m)), true)
  }

  private askMove(live: Live, dir: string): string {
    const { project } = live, to = isProjectFolder(dir) ? matchingFolder(project, dir) : undefined
    if (!to) throw new Error(`${dir} is not a checkout of this project's repo.`)
    this.setMove(live, samePath(to, project) ? undefined : to)
    return to
  }
  private setMove(live: Live, to: string | undefined) {
    if (live.move === to) return
    live.move = to
    for (const { id } of this.store.tabsShowing(live.threadId)) this.hooks.broadcast({ type: "tab.moving", tabId: id, ...(to ? { project: to } : {}) })
  }
  private async moveThread(live: Live, lastMessage: () => string | undefined) {
    const { threadId, move: to } = live, tab = this.store.primaryTab(threadId)
    if (!to || !tab || !this.store.threadRow(tab.id)?.nativeSessionId) return
    const startsOver = await this.turns.startIn(to), tabs = this.store.tabsShowing(threadId)
    // Closing the session also stops the agent's own subagents, so the move waits for a turn that ends with none running.
    if (this.sessions.get(threadId) !== live || !tabs.length || busy(live) || live.move !== to || tabs.some((t) => this.starting.has(t.id)) || live.liveState.subagents.running) return
    try { for (const { id } of tabs) this.store.moveTab(id, to) } finally { this.setMove(live, undefined) }
    const movedAt = lastMessage()
    this.store.loopStore.updateThreadById(threadId, { project: to })
    this.store.updateThreadFor(threadId, { ...startsOver, ...(movedAt ? { movedAt } : {}) }); this.end(live)
  }

  private live(tab: TabInfo): Live {
    const ls = this.store.loopStore, threadId = this.store.ensureThreadId(tab.id), found = this.sessions.get(threadId)
    if (found) return found
    const row = ls.getThreadById(threadId)!, { project } = tab
    const { pluginKey: key, rewind, handoff } = row, agent = this.agent(tab.id), from = this.takesFrom(threadId)
    if (from) ls.moveTasks(from, threadId)
    let created: Live | undefined
    const early: (() => void)[] = []
    const onceReady = (run: (live: Live) => void) => (created ? run(created) : void early.push(() => run(created!)))
    const current = () => !!created && this.sessions.get(threadId) === created
    const eachTab = (run: (tabId: string) => void) => { if (current()) for (const { id } of this.store.tabsShowing(threadId)) run(id) }
    const wake = (news: TaskNews) => {
      const live = created
      if (!live || live.closing) return
      if (live.session.busy && canSteer(agent, live.session)) return this.deliver(live, "steer", news)
      // The answer waits in the thread's queue, which outlives the session.
      this.store.setQueueFor(threadId, [...ls.getQueue(threadId).messages, news]); this.sendNextFor(threadId)
    }
    const taskEnded = () => onceReady((live) => { this.syncCanStop(live); this.closeIfUnshown(live); this.hooks.onNoticesChanged?.() })
    const subagents = { callerOf: (meta: CallMeta) => created?.session.callerOf?.(meta), runs: (id: string) => { const found = created?.liveState.subagents.get(id); return found?.status === "running" && !found.agent } }
    const handoffs = this.hooks.delegations.open({ threadId, wake, taskEnded, subagents, escapesMidPromptSlashCommands: agent.escapesMidPromptSlashCommands, project, settings: () => created?.settings ?? tab, emit: (e) => onceReady((live) => {
      this.take(live, e)
      if (e.kind === "subagent" || e.kind === "subagent.meta") { this.notifyActiveTurns(); this.syncCanStop(live) }
    }) })
    const tools = this.hooks.tools.open([handoffs.tools, ...this.tools(agent, () => created!, { key, project })])
    const followEvent = this.follow(() => created!)
    let handing = !row.nativeSessionId ? handoff : undefined, wasReplaying = !!row.replayReason, advertisedId = publicSessionId(row), advertisedAgent = row.agent
    const session = agent.open(project, (event) => onceReady(() => {
      followEvent(event)
      if ((event.kind === "subagent" || event.kind === "subagent.meta") && event.subagent.status !== "running") handoffs.subagentEnded(event.subagent.id, event.subagent.status === "stopped")
    }), {
      threadId, resume: row.replayReason ? undefined : row.nativeSessionId, settings: tab, tools: tools.server,
      ...(rewind ? { resumeAt: rewind.at, onResumedAt: () => onceReady(() => current() && this.store.updateThreadFor(threadId, { rewind: undefined })) } : {}),
      onSessionId: (id) => onceReady((live) => {
        if (live.closing) return
        const changed = id !== advertisedId || agent.id !== advertisedAgent
        advertisedId = id; advertisedAgent = agent.id
        const nextHandoff = handing ? { ...handing, toModel: live.settings.model } : undefined; handing = undefined
        this.store.bindNativeSession(threadId, agent.id, id, project, nextHandoff ? { handoff: nextHandoff } : undefined, changed)
        if (wasReplaying) { wasReplaying = false; this.hooks.stale(project, "threads") }
      }),
      onSessionLost: () => onceReady((live) => {
        if (live.closing) return
        const cur = ls.getThreadById(threadId), hadSession = !!cur?.nativeSessionId || !!advertisedId
        advertisedId = undefined
        ls.updateThreadById(threadId, { nativeSessionId: null, rewind: null, ...(cur?.handoff ? { handoff: handOffAgain(cur.handoff) } : {}) })
        if (hadSession) eachTab((tabId) => this.hooks.broadcast({ type: "thread.session", tabId }))
      }),
      onRenamed: (title) => onceReady(() => eachTab((tabId) => { this.store.patchTab(tabId, { title }); this.hooks.broadcast({ type: "tab.title", tabId, title }) })),
      onModeChanged: (permissionMode) => onceReady((live) => {
        live.settings = { ...live.settings, permissionMode }
        this.followMode(live)
        eachTab((tabId) => { this.store.patchTab(tabId, { permissionMode }); this.hooks.broadcast({ type: "tab.mode", tabId, permissionMode }) })
      }),
      ...(movable(agent, key) ? { onMoved: (dir: string) => onceReady((live) => void (current() && this.askMove(live, dir))) } : {}),
      onExit: () => onceReady((live) => live.receipts.lose()),
      onUnsent: (messages) => onceReady((live) => {
        const restored = messages.map((m) => ({ ...m, id: live.receipts.returned(m.text)?.newsId ?? m.id, text: stripResentWrappers(m.text) }))
        this.store.prependQueueFor(threadId, restored, live.closing || undefined)
      }),
    })
    created = { threadId, project, pluginKey: key, agent: agent.id, session, handoffs, tools, liveState: new LiveState(this.savedList(threadId)), receipts: new Receipts(), settings: tab, lastTab: tab.id }
    this.sessions.set(threadId, created)
    this.push(threadId, created.liveState.subagents.catchUpEvents())
    for (const run of early.splice(0)) run()
    return created
  }

  private sendNextFor(threadId: string) { const tab = this.store.primaryTab(threadId); if (tab) this.sendNextQueued(tab.id) }

  private follow(live: () => Live) {
    const turn = new TurnWatch()
    let summary: Promise<void> = Promise.resolve()
    return (event: ThreadEvent) => {
      const session = live(), { threadId, project, pluginKey, handoffs, receipts, liveState } = session
      const current = () => this.sessions.get(threadId) === session, ended = turn.take(event)
      // An agent may go on from a stopped turn with a message it did not read, with a result between the two and no idle status.
      if (ended || (event.kind === "item" && event.item.type === "result")) handoffs.stopOver()
      if (ended) {
        receipts.settle(); void this.transcripts.sawOwnTurn(threadId)
        if (pluginKey) this.hooks.turnEnded(this.store.primaryTab(threadId)?.id ?? session.lastTab, pluginKey, ended.outcome)
        if (this.store.frontTab()?.project === project) { this.store.clearSpaceStale(project); this.hooks.stale(project, "space") } else this.store.markSpaceStale(project)
      }
      // Set before `notifyActiveTurns`. The turn's hold on the Mac's sleep ends there, and this entry's takes over.
      const kind = ended?.outcome === "done" ? "finished" : ended?.outcome === "error" && ended.held ? "failed" : undefined
      const stopped = event.kind === "item" && event.item.type === "result" && !!event.item.stopped
      // Where the agent's next piece of work begins. A status may repeat busy mid-turn, and an agent may go on from a result with a message it had not read, with no status between.
      const opens = stopped || (event.kind === "status" && event.busy && !liveState.busy) || (event.kind === "item" && event.item.type === "user" && !event.item.waiting)
      // The next turn may start at once, from the queue, and end before a device has heard the agent's message. So only a failure or a stop takes its place.
      const noticed = this.turnNotices.get(threadId), message = noticed?.kind === "message" && this.now() - noticed.at < TURN_NOTICE_MS
      let noticeChanged = false
      if (kind && liveState.busy && !liveState.isStopping) { if (kind === "failed" || (!message && !session.notified)) { this.turnNotices.set(threadId, { kind, at: this.now() }); noticeChanged = true } }
      else if (opens) {
        session.notified = false
        if (stopped || !message) { noticeChanged = this.turnNotices.delete(threadId) }
      }
      // Taken also while no tab shows the thread, so it shows the turn so far when it comes back.
      const shown: ThreadEvent = event.kind === "item" ? { ...event, item: unwrapUserItem(event.item) } : event.kind === "status" ? { ...event, canStop: busy(session) } : event
      const told = liveState.take(shown)
      if (event.kind === "status" || event.kind === "subagent" || event.kind === "subagent.meta" || ended) this.notifyActiveTurns()
      if (noticeChanged || ended || event.kind === "status" || event.kind === "stopping" || event.kind === "subagent" || event.kind === "subagent.meta" || (event.kind === "item" && (event.item.type === "permission" || event.item.type === "question" || event.item.type === "result"))) this.hooks.onNoticesChanged?.()
      if (!current()) return
      if (event.kind === "context") this.store.updateThreadFor(threadId, { context: event.reading ?? undefined })
      if (!this.store.primaryTab(threadId)) { if (ended) this.closeIfUnshown(session); return }
      if (event.kind === "item" && event.item.type === "user" && !event.item.steered && !event.item.selfStarted) this.turns.noteTurnStart(threadId, project, event.item.id)
      this.push(threadId, told)
      if (event.kind === "item" && event.item.type === "result" && turn.message) summary = this.turns.end(threadId, project, turn.message, current, event.item.id)
      if (!ended) return
      if (ended.held) this.store.setQueueHeldFor(threadId, true)
      void summary.then(async () => {
        if (!current()) return
        await this.moveThread(session, () => turn.lastMessage).catch((e) => this.hooks.broadcast({ type: "error", message: "Comet could not move the thread into the worktree", detail: errorMessage(e) }))
        if (!ended.held) this.sendNextFor(threadId)
      })
    }
  }

  private tools(agent: Driver, live: () => Live, { key, project }: { readonly key: string | undefined; readonly project: string }): ToolGroup[] {
    // Beside the thread means in the tab the user looks at, if that one shows it.
    const shownIn = (action = "open anything beside it") => {
      const { threadId } = live(), tab = this.sessions.get(threadId) === live() ? this.store.primaryTab(threadId) : undefined
      if (!tab) throw new Error(`This thread is no longer on show in its tab, so Comet cannot ${action}.`)
      return tab.id
    }
    return [
      ...(this.hooks.mcpGateway ? [mcpGatewayTools(this.hooks.mcpGateway, project)] : []),
      ...(movable(agent, key) ? [moveTools((dir) => this.askMove(live(), dir))] : []),
      ...(agent.drawsVisuals ? [SHOW_TOOLS] : []),
      viewPaneTools({
        project: () => live().move ?? project, reviewFolder: (scope) => reviewFolderFor(project, live().move, scope),
        changes: async (scope) => (await this.turns.reviewFor(live().threadId, project, live().move, scope)).files,
        showFile: (path, line) => this.hooks.broadcast({ type: "file.show", tabId: shownIn(), path, ...(line ? { line } : {}) }),
        showReview: (scope, path) => this.hooks.broadcast({ type: "review.show", tabId: shownIn(), scope, ...(path ? { path } : {}) }),
      }),
      notifyTools((message) => {
        shownIn("notify the user of it")
        const session = live(), { threadId } = session
        if (session.notified) throw new Error("This turn already sent the user a notification. Each turn can send one.")
        session.notified = true
        this.turnNotices.set(threadId, { kind: "message", message, at: this.now() })
        this.hooks.onNoticesChanged?.()
        for (const { id } of this.store.tabsShowing(threadId)) this.hooks.broadcast({ type: "thread.notice", tabId: id, message })
      }),
    ]
  }
}
