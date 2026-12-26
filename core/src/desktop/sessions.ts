import type { TurnOutcome } from "@comet/plugin"
import { followUpFor, isSlashCommand, type AgentId, type CoreMessage, type FollowUp, type ImageAttachment, type ProjectPart, type TabInfo, type ThreadEvent, type ThreadItem } from "@comet/protocol"
import { canSteer, type Driver, type DriverSession, type Rewound } from "../engine/driver"
import { Receipts, type Receipted } from "../engine/receipts"
import type { Agents } from "../engine/registry"
import type { LoopStore } from "../engine/store"
import type { Delegations, Handoffs } from "../delegate/delegations"
import type { TaskNews } from "../delegate/news"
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
import { createWorktree, matchingFolder, samePath } from "../engine/git/worktrees"
import { DeltaCoalescer } from "./coalescer"
import { LiveState } from "./live-state"
import { handOffAgain, keyedId, refAgent, refSession, tabQueueOwner } from "./state"
import { publicSessionId, tasksFrom, type Store } from "./store"
import type { Transcripts } from "./transcripts"
import { TurnWatch } from "./turn"
import type { Turns } from "./turns"
import { viewPaneTools } from "./view-pane"

interface Live { readonly agent: AgentId; readonly session: DriverSession; readonly handoffs: Handoffs; readonly tools: SessionTools; readonly liveState: LiveState; move?: string; closing?: boolean; readonly receipts: Receipts<Sent> }
/** `newsId` is set on news of a task, so it goes back to the queue under its own id. */
interface Sent extends Receipted { readonly newsId?: string | undefined }
interface Message { readonly text: string; readonly images?: readonly ImageAttachment[]; readonly id?: string; readonly newWorktree?: boolean }
interface Starting extends Message { newWorktree?: boolean; settled?: "removed" | "returned"; readonly pause?: true }
class Unsent extends Error { constructor(override readonly cause: unknown, readonly settled?: "waits" | Starting["settled"]) { super(errorMessage(cause)) } }
export interface SessionHooks {
  readonly broadcast: Send; readonly agents: Pick<Agents, "get" | "all"> & { readonly store?: LoopStore }
  readonly delegations: Pick<Delegations, "open" | "closeUnder">; readonly tools: Pick<ToolSessions, "open">; readonly mcpGateway?: McpGateway
  readonly stale: (project: string, part: ProjectPart) => void; readonly turnEnded: (tabId: string, threadKey: string, outcome: TurnOutcome) => void
  readonly projectClosed?: (project: string) => void
  readonly onActiveTurnsChanged?: () => void
}

const THREAD_GONE = new Error("The message was not sent, since its thread left the tab first.")
const movable = (agent: Driver, key: string | undefined) => !!agent.movesThreads && !key
// A task handed off from the session runs on after its call returns, and closing the session stops it.
const busy = (live: Live) => live.session.busy || live.handoffs.running()
const end = (live: Live) => { live.closing = true; live.session.close(); live.receipts.clear(); live.handoffs.close(); live.tools.close() }

export class Sessions {
  private readonly sessions = new Map<string, Live>()
  private readonly parked = new Map<string, { readonly tabId: string; readonly project: string; readonly live: Live }>()
  private readonly starting = new Map<string, Starting>()
  private readonly coalescer: DeltaCoalescer
  private lastActiveTurns = 0

  readonly handlers: Handlers<
    "tab.move" | "session.send" | "session.interrupt" | "session.forceStop" | "queue.send" | "queue.remove" | "queue.resume" | "tasks.stop" | "permission.answer" | "question.answer"
  > = {
    "tab.move": ({ tabId, project }) => { this.requireUnstarted(tabId); this.closeSession(tabId); this.store.moveTab(tabId, project) },
    "session.send": ({ tabId, text, images = [], followUp, newWorktree = false }, reply) => this.sendTyped(tabId, { text, images }, { followUp, newWorktree }, reply),
    "session.interrupt": ({ tabId }) => { const l = this.sessions.get(tabId); if (!l) return; l.handoffs.stop(l.session.busy); this.syncCanStop(tabId, l); return l.session.interrupt() },
    "session.forceStop": ({ tabId }) => { if (this.sessions.get(tabId)?.session.forceStop()) this.close(tabId) },
    "queue.send": ({ tabId, id }) => this.sendQueued(tabId, id),
    "queue.remove": ({ tabId, id }, reply) => this.removeQueued(tabId, id, reply),
    "queue.resume": ({ tabId }) => { this.store.setQueueHeld(tabId, false); this.sendNextQueued(tabId) },
    "tasks.stop": async ({ tabId, ids }) => { const l = this.sessions.get(tabId); if (!l) return; const rest = ids.filter((id) => !l.handoffs.stopTask(id)); this.syncCanStop(tabId, l); if (rest.length) await l.session.stopTasks?.(rest) },
    "permission.answer": ({ tabId, requestId, answer }) => { const l = this.sessions.get(tabId); if (l && !l.handoffs.answerPermission(requestId, answer)) l.session.answerPermission(requestId, answer) },
    "question.answer": ({ tabId, requestId, answers }) => { const l = this.sessions.get(tabId); if (l && !l.handoffs.answerQuestion(requestId, answers)) l.session.answerQuestion(requestId, answers) },
  }

  constructor(private readonly store: Store, private readonly turns: Turns, private readonly transcripts: Transcripts, private readonly hooks: SessionHooks) {
    this.coalescer = new DeltaCoalescer((tabId, event) => this.hooks.broadcast({ type: "session.event", tabId, event }), 12, (tabId) => this.store.frontTab()?.id === tabId)
  }

  flush(tabId: string) { this.coalescer.flush(tabId) }
  hasLive(tabId: string) { return !!this.sessions.get(tabId)?.liveState.active }
  liveItemIds(tabId: string): ReadonlySet<string> { return this.sessions.get(tabId)?.liveState.itemIds() ?? new Set() }
  // Deltas still in the coalescer would reach a client twice: once in the merged items and again when they flush.
  mergeLiveItems(tabId: string, persisted: readonly ThreadItem[]): ThreadItem[] { this.flush(tabId); const l = this.sessions.get(tabId); return l ? l.liveState.mergeItems(persisted) : [...persisted] }
  // Sends the session's state that no item carries. A client drops that state with every `session.history`, so each one
  // sent for a tab that may have a live session is followed by this.
  catchUp(tabId: string, send: Send, includeRequests = false) {
    const l = this.sessions.get(tabId)
    if (!l) return
    for (const event of l.liveState.catchUpEvents(l.handoffs.pending(), includeRequests)) send({ type: "session.event", tabId, event })
    if (l.move) send({ type: "tab.moving", tabId, project: l.move })
  }
  // Tells when a task starts or ends between turns. A turn's own status carries the rest. A session that closes in a
  // turn may no longer be busy, and must not read as a turn that ended.
  private syncCanStop(tabId: string, live: Live) {
    const canStop = busy(live)
    if (live.liveState.busy || live.liveState.canStop === canStop) return
    const event: ThreadEvent = { kind: "status", busy: false, canStop }
    live.liveState.take(event)
    if (this.sessions.get(tabId) === live) this.coalescer.push(tabId, event)
  }
  movingTo(tabId: string) { return this.sessions.get(tabId)?.move }
  working(tabId: string) { const l = this.sessions.get(tabId); return (!!l && busy(l)) || this.starting.has(tabId) }
  requireIdle(tabId: string, action: string) {
    if (!this.working(tabId)) return
    if (this.starting.has(tabId) || this.sessions.get(tabId)?.session.busy) throw new Error(`Stop ${this.agent(tabId).name} before you ${action}.`)
    throw new Error(`Wait for the subagents this thread started, or stop them, before you ${action}.`)
  }
  restoreFiles(tabId: string, messageId: string) { return this.live(this.store.tab(tabId)).session.restoreFiles!(messageId) }
  rewindLive(tabId: string, messageId: string): Promise<Rewound> | undefined { const l = this.sessions.get(tabId); return l && this.agent(tabId).features.includes("live-rewind") ? l.session.rewind!(messageId) : undefined }
  close(tabId: string) { this.closeSession(tabId); this.coalescer.drop(tabId); this.starting.delete(tabId); this.notifyActiveTurns(); this.store.setQueueHeld(tabId, true) }
  closeSession(tabId: string) { this.coalescer.flush(tabId); const l = this.sessions.get(tabId); if (l) { this.setMove(tabId, l, undefined); end(l) } this.sessions.delete(tabId); this.notifyActiveTurns() }
  closeAll() {
    this.coalescer.close(); this.starting.clear()
    for (const l of [...this.sessions.values(), ...[...this.parked.values()].map((p) => p.live)]) end(l)
    this.notifyActiveTurns()
  }
  // A message still starting or a session with running subagents counts as active, so a drain waits for them.
  // Long-lived background shell tasks do not block an idle drain indefinitely.
  activeTurnCount(): number {
    const running = new Set<DriverSession>()
    for (const l of [...this.sessions.values(), ...[...this.parked.values()].map((p) => p.live)]) {
      if (l.session.busy || l.liveState.hasRunningSubagents()) running.add(l.session)
    }
    let starting = 0
    for (const [tabId, entry] of this.starting) {
      const live = this.sessions.get(tabId)
      if (!entry.pause && !(live && running.has(live.session))) starting++
    }
    return running.size + starting
  }
  private notifyActiveTurns() {
    const count = this.activeTurnCount()
    if (count === this.lastActiveTurns) return
    this.lastActiveTurns = count
    this.hooks.onActiveTurnsChanged?.()
  }
  private agent(tabId: string): Driver { return this.hooks.agents.get(this.store.agentOf(tabId)) }
  releaseProjectIfUnused(project: string) {
    if (!this.store.saved.tabs.some((t) => t.project === project) && ![...this.parked.values()].some((p) => p.project === project)) {
      this.hooks.projectClosed?.(project)
    }
  }
  // A parked session stays while its turn or a task it handed off runs.
  private releaseParked(live: Live) {
    if (busy(live)) return
    for (const [id, p] of this.parked) if (p.live === live) { this.parked.delete(id); end(p.live); this.releaseProjectIfUnused(p.project) }
    this.notifyActiveTurns()
  }
  closeParkedFor(project: string) {
    for (const [id, p] of [...this.parked.entries()]) if (p.project === project) { this.parked.delete(id); end(p.live) }
    this.notifyActiveTurns()
  }
  private started(tabId: string) { const r = this.store.threadRow(tabId); return !!(r && (publicSessionId(r) || r.handoff)) || !!this.sessions.get(tabId)?.session.busy }
  private requireWorktreeAhead(tabId: string) { if (this.started(tabId)) throw new Error("The message was to start a thread in a new worktree, but the tab’s thread has already started. Edit the message to send it here.") }
  private requireUnstarted(tabId: string) {
    this.store.tab(tabId)
    if (this.store.threadKeyOf(tabId)) throw new Error("A plugin's thread stays in the folder its key belongs to.")
    if (this.started(tabId) || this.starting.has(tabId)) throw new Error("A tab can change its project only before its thread starts.")
  }

  private async sendTyped(tabId: string, message: Message, { followUp, newWorktree }: { followUp?: FollowUp; newWorktree: boolean }, reply: Send) {
    const images = message.images ?? [], before = this.store.findTab(tabId)?.project
    const giveBack = (why: unknown, settled?: Unsent["settled"]) => {
      if (settled === "removed" || settled === "returned") throw why
      if (!settled) reply({ type: "session.unsent", tabId, text: message.text, images, newWorktree: newWorktree && this.store.findTab(tabId)?.project === before })
      else if (newWorktree) reply({ type: "worktree.waitEnded", tabId, again: false })
      throw why
    }
    try { checkImages(images); if (newWorktree && !this.starting.has(tabId)) this.requireUnstarted(tabId) } catch (e) { giveBack(e) }
    await this.send(tabId, message, followUp, newWorktree).catch((e) => { if (e instanceof Unsent) giveBack(e.cause, e.settled); throw e })
  }

  private async send(tabId: string, message: Message, followUp: FollowUp = "steer", newWorktree = false) {
    const running = this.sessions.get(tabId)?.session
    if (running?.busy && followUpFor(message.text, followUp) === "steer" && canSteer(this.agent(tabId), running)) return running.steer!(message.text, message.images)
    if (running?.busy || this.starting.has(tabId)) return void this.store.addQueue(tabId, message.text, message.images ?? [], !!this.starting.get(tabId)?.newWorktree)
    if (!newWorktree) return this.start(tabId, message)
    const queued = this.store.addQueue(tabId, message.text, message.images ?? [], true, true)
    await this.start(tabId, queued).catch((e) => { if (e instanceof Unsent && !e.settled) this.store.removeQueue(tabId, queued.id); throw e })
  }

  private async start(tabId: string, message: Message) {
    const still = this.store.watch(tabId), starting: Starting = { ...message }, current = () => still() && this.starting.get(tabId) === starting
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
        this.closeSession(tabId); this.store.moveTab(tabId, folder)
        if (this.store.findTab(tabId)) this.store.loopStore.clearQueueWorktreeFlag(tabQueueOwner(tabId))
        starting.newWorktree = false
      }
      if (current()) await this.turns.begin(tabId)
      const inContext = current() ? await this.withContext(tabId, starting.text) : starting.text
      if (!current()) throw THREAD_GONE
      const { id, text, images = [] } = starting
      this.store.dropStrayNews(tabId)
      if (id && !this.store.loopStore.hasQueueItem(tabQueueOwner(tabId), id)) { this.starting.delete(tabId); this.notifyActiveTurns(); return this.sendNextQueued(tabId) }
      if (this.sessions.get(tabId)?.session.busy) return void (id || this.store.addQueue(tabId, text, images, false))
      const live = this.live(this.store.tab(tabId)), note = live.handoffs.stopNote()
      handed = true
      if (id) this.store.removeQueue(tabId, id)
      this.deliver(live, "send", { id, text, images }, inContext, note)
    } catch (error) {
      if (still() && !starting.settled) this.store.setQueueHeld(tabId, true)
      const waits = !current() && !!starting.id && this.store.keepsQueued(tabId, starting.id)
      throw handed ? error : new Unsent(error, starting.settled ?? (waits ? "waits" : undefined))
    } finally { if (this.starting.get(tabId) === starting) { this.starting.delete(tabId); this.notifyActiveTurns() } }
    void this.turns.recordBranch(tabId)
  }

  /** Gives the message to the agent as `inContext`, after the note. */
  private deliver(live: Live, how: "send" | "steer", { id, text, images }: Message, inContext = text, note?: StopNote) {
    const newsId = isTaskMessage(text) ? id : undefined
    const { text: prompt, told } = withStopNote({ text: inContext, told: newsId ? (reached) => live.handoffs.told(newsId, reached) : undefined }, note)
    live.receipts.deliver(prompt, { newsId, told }, () => live.session[how]!(prompt, images))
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
    if (!queued || this.starting.has(tabId)) return
    if (queued.newWorktree) this.requireWorktreeAhead(tabId)
    const live = this.sessions.get(tabId)
    if (!live?.session.busy) return this.start(tabId, queued).catch((e) => Promise.reject(e instanceof Unsent ? e.cause : e))
    if (canSteer(this.agent(tabId), live.session)) { this.deliver(live, "steer", queued); this.store.removeQueue(tabId, id) }
  }
  private removeQueued(tabId: string, id: string, reply: Send) {
    const removed = this.store.queue(tabId).messages.find((m) => m.id === id), starting = this.starting.get(tabId), going = starting?.id === id
    this.store.removeQueue(tabId, id)
    if (!removed?.newWorktree || (starting?.newWorktree && !going)) return
    reply({ type: "worktree.waitEnded", tabId, again: true })
    if (going) { starting.settled = "removed"; this.starting.delete(tabId); this.notifyActiveTurns(); this.sendNextQueued(tabId) }
  }
  private sendNextQueued(tabId: string) {
    if (this.starting.has(tabId) || this.sessions.get(tabId)?.session.busy) return
    const next = this.store.nextQueued(tabId)
    if (next) this.start(tabId, next).catch((e) => this.hooks.broadcast({ type: "error", message: "Comet could not send a queued message", detail: errorMessage(e) }))
  }

  leaveAgent(tabId: string, left: TabInfo) {
    const live = this.sessions.get(tabId), ls = this.store.loopStore
    if (live && !busy(live) && live.agent !== this.store.agentOf(tabId)) this.closeSession(tabId)
    const row = this.store.threadRow(tabId), sessionId = row ? publicSessionId(row) : undefined, agent = row?.agent ?? left.agent
    if ((live && busy(live)) || this.starting.has(tabId)) return void (sessionId && this.hooks.broadcast({ type: "thread.session", tabId, sessionId, agent }))
    if (sessionId && row && agent === left.agent) {
      this.closeSession(tabId)
      this.store.bindThread(tabId, ls.createThread({
        project: this.store.projectOf(tabId), branch: row.branch, pluginKey: row.pluginKey, threadStart: row.threadStart, turnFrom: row.turnFrom, turnTo: row.turnTo,
        handoff: { from: row.id, fromModel: left.model, ...(row.rewind ? { rewind: row.rewind } : {}) },
      }))
    } else if (row?.handoff && !sessionId) {
      const h = row.handoff, source = this.transcripts.resolveHandoffSource(h.from), sourceAgent = source?.agent ?? refAgent(h.from)
      if (sourceAgent === this.store.tab(tabId).agent) {
        const pendingId = this.store.threadIdOf(tabId), targetId = source?.id ?? ls.ensureByNative(sourceAgent, refSession(h.from), this.store.projectOf(tabId))
        if (h.rewind) ls.updateThreadById(targetId, { rewind: h.rewind })
        if (pendingId && pendingId !== targetId) ls.moveTasks(pendingId, targetId)
        this.store.bindThread(tabId, targetId)
        if (pendingId && pendingId !== targetId) ls.deleteById(pendingId)
      }
    } else return
    void this.showAgain(tabId)
  }
  configure(tab: TabInfo) {
    const live = this.sessions.get(tab.id), failed = (message: string) => (e: unknown) => this.hooks.broadcast({ type: "error", message, detail: errorMessage(e) })
    live?.session.configure(tab).catch(failed("Comet could not change how the thread runs"))
    live?.handoffs.followMode().catch(failed("Comet could not change how the thread’s subagents run"))
    const row = this.store.threadRow(tab.id)
    if (row?.handoff && !publicSessionId(row)) void this.showAgain(tab.id)
  }
  private async showAgain(tabId: string) { await this.transcripts.show(tabId, this.hooks.broadcast, (items) => this.mergeLiveItems(tabId, items)); this.catchUp(tabId, this.hooks.broadcast) }

  async openKey(tabId: string, { key, title, prompt }: KeyedThread) {
    const leaving = this.store.threadRow(tabId)
    if (leaving?.pluginKey === key) return
    const { project } = this.store.tab(tabId), starting = this.starting.get(tabId), liveOld = this.sessions.get(tabId)
    this.starting.delete(tabId)
    this.notifyActiveTurns()
    if (liveOld && busy(liveOld) && leaving?.pluginKey) { this.sessions.delete(tabId); this.parked.set(keyedId(project, leaving.pluginKey), { tabId, project, live: liveOld }) } else this.closeSession(tabId)
    const beforeQ = this.store.queue(tabId)
    if (!leaving?.pluginKey) {
      for (const { id, text, images = [] } of beforeQ.messages.toReversed()) { if (starting?.id === id) starting.settled = "returned"; if (!isTaskMessage(text)) this.hooks.broadcast({ type: "session.unsent", tabId, text, images, newWorktree: false }) }
      this.store.loopStore.deleteQueue(tabQueueOwner(tabId))
    } else this.store.parkKeyed(tabId, project, leaving.pluginKey, leaving.id)
    const shownElsewhere = this.store.findTabShowingKey(project, key)
    this.store.bindThread(tabId, this.store.takeKeyed(tabId, project, key) ?? (shownElsewhere ? this.store.threadIdOf(shownElsewhere.id) : undefined) ?? this.store.loopStore.createThread({ project, pluginKey: key }))
    const afterQ = this.store.queue(tabId)
    if (beforeQ.messages.length || beforeQ.held || afterQ.messages.length || afterQ.held) this.store.broadcastQueue(tabId, afterQ)
    const still = this.store.watch(tabId), keyStr = keyedId(project, key), back = this.parked.get(keyStr)
    const live = back?.tabId === tabId ? (this.parked.delete(keyStr), this.sessions.set(tabId, back.live), back.live) : undefined
    if (title) this.hooks.broadcast({ type: "tab.title", tabId, title })
    const items = await this.transcripts.read(tabId)
    if (!still()) return
    const merged = this.mergeLiveItems(tabId, items), running = live?.session.busy ?? false
    this.hooks.broadcast(this.transcripts.message(tabId, running && merged.at(-1)?.type === "result" ? merged.slice(0, -1) : merged))
    this.catchUp(tabId, this.hooks.broadcast)
    this.transcripts.fillContext(tabId)
    if (!running) this.sendNextQueued(tabId)
    if (!this.store.thread(tabId).sessionId && prompt) await this.send(tabId, { text: prompt }).catch((e) => { if (!(e instanceof Unsent && e.cause === THREAD_GONE)) throw e })
  }

  private askMove(tabId: string, live: Live, dir: string): string {
    const project = this.store.projectOf(tabId), to = isProjectFolder(dir) ? matchingFolder(project, dir) : undefined
    if (!to) throw new Error(`${dir} is not a checkout of this project's repo.`)
    this.setMove(tabId, live, samePath(to, project) ? undefined : to)
    return to
  }
  private setMove(tabId: string, live: Live, to: string | undefined) {
    if (live.move === to) return
    live.move = to
    this.hooks.broadcast({ type: "tab.moving", tabId, ...(to ? { project: to } : {}) })
  }
  private async moveThread(tabId: string, live: Live, lastMessage: () => string | undefined) {
    const to = live.move, row = this.store.threadRow(tabId)
    if (!to || !row?.nativeSessionId) return
    const startsOver = await this.turns.startIn(to)
    // Closing the session also stops the agent's own subagents, so the move waits for a turn that ends with none running.
    if (this.sessions.get(tabId) !== live || busy(live) || live.move !== to || this.starting.has(tabId) || live.liveState.hasRunningSubagents()) return
    try { this.store.moveTab(tabId, to) } finally { this.setMove(tabId, live, undefined) }
    const movedAt = lastMessage()
    this.store.loopStore.updateThreadById(row.id, { project: to, ...(movedAt ? { movedAt } : {}) })
    this.store.updateThread(tabId, { ...startsOver, ...(movedAt ? { movedAt } : {}) }); this.closeSession(tabId)
  }

  private live(tab: TabInfo): Live {
    const found = this.sessions.get(tab.id)
    if (found) return found
    const ls = this.store.loopStore, threadId = this.store.ensureThreadId(tab.id), row = ls.getThreadById(threadId)!
    const { pluginKey: key, rewind, handoff } = row, agent = this.agent(tab.id), from = tasksFrom(row)
    // The tasks go with a thread once its next agent takes over, so one that goes back first still has them.
    if (from) ls.moveTasks(from, threadId)
    let created: Live | undefined
    const early: (() => void)[] = []
    const onceReady = (run: (live: Live) => void) => (created ? run(created) : void early.push(() => run(created!)))
    const current = () => !!created && this.sessions.get(tab.id) === created
    const wake = (news: TaskNews) => {
      const live = created
      if (!live || live.closing) return
      if (current() && live.session.busy && canSteer(this.agent(tab.id), live.session)) return this.deliver(live, "steer", news)
      // The answer waits in the thread's queue, which outlives the session and follows a plugin thread out of its tab.
      const shows = current() ? tab.id : key ? this.store.findTabShowingKey(tab.project, key)?.id : undefined
      if (shows) { this.store.setQueue(shows, [...this.store.queue(shows).messages, news]); this.sendNextQueued(shows) } else if (key) this.store.putFirstKeyedQueue(tab.project, key, [news])
    }
    const taskEnded = () => onceReady((live) => { this.syncCanStop(tab.id, live); if (!current()) this.releaseParked(live) })
    const handoffs = this.hooks.delegations.open({ threadId, wake, taskEnded, escapesMidPromptSlashCommands: agent.escapesMidPromptSlashCommands, project: tab.project, settings: () => this.store.findTab(tab.id) ?? tab, emit: (e) => onceReady((live) => {
      live.liveState.take(e)
      if (current()) this.coalescer.push(tab.id, e)
      if (e.kind === "subagent" || e.kind === "subagent.meta") { this.notifyActiveTurns(); this.syncCanStop(tab.id, live) }
    }) })
    const tools = this.hooks.tools.open([handoffs.tools, ...this.tools(tab, agent, key, () => created!)])
    const followEvent = this.follow(tab, key, () => created!)
    let handing = !row.nativeSessionId ? handoff : undefined, wasReplaying = !!row.replayReason, advertisedId = publicSessionId(row), advertisedAgent = row.agent
    const session = agent.open(tab.project, (event) => onceReady(() => followEvent(event)), {
      threadId, resume: row.replayReason ? undefined : row.nativeSessionId, settings: tab, tools: tools.server,
      ...(rewind ? { resumeAt: rewind.at, onResumedAt: () => onceReady(() => current() && this.store.updateThread(tab.id, { rewind: undefined })) } : {}),
      onSessionId: (id) => onceReady((live) => {
        if (live.closing) return
        const changed = id !== advertisedId || agent.id !== advertisedAgent
        advertisedId = id; advertisedAgent = agent.id
        const nextHandoff = handing ? { ...handing, toModel: tab.model } : undefined; handing = undefined
        this.store.bindNativeSession(threadId, agent.id, id, tab.project, nextHandoff ? { handoff: nextHandoff } : undefined, changed)
        if (wasReplaying) { wasReplaying = false; this.hooks.stale(tab.project, "threads") }
      }),
      onSessionLost: () => onceReady((live) => {
        if (live.closing) return
        const cur = ls.getThreadById(threadId), hadSession = !!cur?.nativeSessionId || !!advertisedId
        advertisedId = undefined
        ls.updateThreadById(threadId, { nativeSessionId: null, rewind: null, ...(cur?.handoff ? { handoff: handOffAgain(cur.handoff) } : {}) })
        if (current() && hadSession) this.hooks.broadcast({ type: "thread.session", tabId: tab.id })
      }),
      onRenamed: (title) => onceReady(() => { if (current()) { this.store.patchTab(tab.id, { title }); this.hooks.broadcast({ type: "tab.title", tabId: tab.id, title }) } }),
      onModeChanged: (permissionMode) => onceReady(() => { if (current()) { this.store.patchTab(tab.id, { permissionMode }); this.hooks.broadcast({ type: "tab.mode", tabId: tab.id, permissionMode }) } }),
      ...(movable(agent, key) ? { onMoved: (dir: string) => onceReady((live) => void (current() && this.askMove(tab.id, live, dir))) } : {}),
      onExit: () => onceReady((live) => live.receipts.lose()),
      onUnsent: (messages) => onceReady((live) => {
        const restored = messages.map((m) => ({ ...m, id: live.receipts.returned(m.text)?.newsId ?? m.id, text: stripResentWrappers(m.text) }))
        const shows = current() ? tab.id : key ? this.store.findTabShowingKey(tab.project, key)?.id : undefined
        if (!shows) return void (key && this.store.putFirstKeyedQueue(tab.project, key, restored, live.closing ? true : undefined))
        this.store.setQueue(shows, [...restored, ...this.store.queue(shows).messages])
        if (live.closing) this.store.setQueueHeld(shows, true)
      }),
    })
    created = { agent: agent.id, session, handoffs, tools, liveState: new LiveState(), receipts: new Receipts() }
    this.sessions.set(tab.id, created)
    for (const run of early.splice(0)) run()
    return created
  }

  private follow(tab: TabInfo, key: string | undefined, live: () => Live) {
    const current = () => this.sessions.get(tab.id) === live(), turn = new TurnWatch()
    let summary: Promise<void> = Promise.resolve()
    return (event: ThreadEvent) => {
      const ended = turn.take(event)
      // An agent may go on from a stopped turn with a message it did not read, with a result between the two and no idle status.
      if (ended || (event.kind === "item" && event.item.type === "result")) live().handoffs.stopOver()
      if (ended) {
        live().receipts.settle()
        if (key) this.hooks.turnEnded(tab.id, key, ended.outcome)
        if (this.store.frontTab()?.project === tab.project) { this.store.clearSpaceStale(tab.project); this.hooks.stale(tab.project, "space") } else this.store.markSpaceStale(tab.project)
      }
      // A parked session keeps its live state, so the thread shows the turn so far when it comes back.
      const shown: ThreadEvent = event.kind === "item" ? { ...event, item: unwrapUserItem(event.item) } : event.kind === "status" ? { ...event, canStop: busy(live()) } : event
      live().liveState.take(shown)
      if (event.kind === "status" || event.kind === "subagent" || event.kind === "subagent.meta" || ended) this.notifyActiveTurns()
      if (!current()) { if (ended) this.releaseParked(live()); return }
      if (event.kind === "context") this.store.updateThread(tab.id, { context: event.reading ?? undefined })
      if (event.kind === "item") {
        const { item } = event
        if (item.type === "user" && !item.steered && !item.selfStarted) this.turns.noteTurnStart(tab.id, item.id)
        this.coalescer.push(tab.id, shown)
        if (item.type === "result" && turn.message) summary = this.turns.end(tab.id, turn.message, current, item.id)
      } else this.coalescer.push(tab.id, shown)
      if (!ended) return
      if (ended.held) this.store.setQueueHeld(tab.id, true)
      void summary.then(async () => {
        if (!current()) return
        await this.moveThread(tab.id, live(), () => turn.lastMessage).catch((e) => this.hooks.broadcast({ type: "error", message: "Comet could not move the thread into the worktree", detail: errorMessage(e) }))
        if (!ended.held) this.sendNextQueued(tab.id)
      })
    }
  }

  private tools(tab: TabInfo, agent: Driver, key: string | undefined, live: () => Live): ToolGroup[] {
    const shown = (m: CoreMessage) => { if (this.sessions.get(tab.id) !== live()) throw new Error("This thread is no longer on show in its tab, so Comet cannot open anything beside it."); this.hooks.broadcast(m) }
    return [
      ...(this.hooks.mcpGateway ? [mcpGatewayTools(this.hooks.mcpGateway, tab.project)] : []),
      ...(movable(agent, key) ? [moveTools((dir) => this.askMove(tab.id, live(), dir))] : []),
      ...(agent.drawsVisuals ? [SHOW_TOOLS] : []),
      viewPaneTools({
        project: () => tab.project, reviewFolder: (scope) => this.turns.reviewFolder(tab.id, scope), changes: (scope) => this.turns.review(tab.id, scope),
        showFile: (path, line) => shown({ type: "file.show", tabId: tab.id, path, ...(line ? { line } : {}) }),
        showReview: (scope, path) => shown({ type: "review.show", tabId: tab.id, scope, ...(path ? { path } : {}) }),
      }),
    ]
  }
}
