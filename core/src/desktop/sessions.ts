import type { TurnOutcome } from "@comet/plugin"
import { followUpFor, isSlashCommand, type AgentId, type CoreMessage, type FollowUp, type ImageAttachment, type PermissionAnswer, type ProjectPart, type TabInfo, type ThreadEvent } from "@comet/protocol"
import type { Driver, DriverSession, Rewound } from "../engine/driver"
import type { Agents } from "../engine/registry"
import type { LoopStore, MirroredThreadMeta } from "../engine/store"
import type { Delegations, Handoffs } from "../delegate/delegations"
import type { McpGateway } from "../engine/mcp/gateway"
import { mcpGatewayTools } from "../engine/mcp/meta-tools"
import { expandSkill } from "../engine/skills/expand"
import { stripPromptWrappers, unwrapUserItem } from "../engine/prompt-wrappers"
import type { SkillsRegistry } from "../engine/skills/registry"
import { skillTools } from "../engine/skills/tool"
import { errorMessage } from "../platform/errors"
import type { Handlers, Send } from "../platform/handlers"
import { checkImages } from "../platform/images"
import type { KeyedThread } from "../plugins/plugins"
import { isProjectFolder } from "../engine/project/project-path"
import { moveTools } from "../engine/git/move-tool"
import type { SessionTools, ToolSessions } from "../engine/mcp/sessions"
import type { ToolGroup } from "../engine/mcp/tool"
import { viewPaneTools } from "./view-pane"
import { TurnWatch } from "./turn"
import { SHOW_TOOLS } from "../visuals/show"
import { createWorktree, matchingFolder, samePath } from "../engine/git/worktrees"
import { continuationPrompt, handoffPrompt } from "../engine/handoff"
import { DeltaCoalescer } from "./coalescer"
import type { Queue } from "./queue"
import { handOffAgain, keyedId, refAgent, refSession, type Handoff } from "./state"
import { publicSessionId, type Store } from "./store"
import type { Transcripts } from "./transcripts"
import type { Turns } from "./turns"

type SessionMessage =
  | "tab.move"
  | "session.send"
  | "session.interrupt"
  | "session.forceStop"
  | "queue.send"
  | "queue.remove"
  | "queue.resume"
  | "tasks.stop"
  | "permission.answer"
  | "question.answer"

interface Live {
  readonly agent: AgentId
  readonly session: DriverSession
  readonly handoffs: Handoffs
  readonly tools: SessionTools
  move?: string
  closing?: boolean
}

interface Message {
  readonly text: string
  readonly images?: readonly ImageAttachment[]
  readonly id?: string
  readonly newWorktree?: boolean
}

interface Starting extends Message {
  newWorktree?: boolean
  settled?: "removed" | "returned"
}

class Unsent extends Error {
  constructor(
    override readonly cause: unknown,
    readonly settled?: "waits" | Starting["settled"],
  ) {
    super(errorMessage(cause))
  }
}

class ThreadGone extends Error {
  constructor() {
    super("The message was not sent, since its thread left the tab first.")
  }
}

export interface SessionHooks {
  readonly broadcast: Send
  readonly agents: Pick<Agents, "get" | "all"> & { readonly store?: LoopStore }
  readonly delegations: Pick<Delegations, "open">
  readonly tools: Pick<ToolSessions, "open">
  readonly mcpGateway?: McpGateway
  readonly skills?: SkillsRegistry
  readonly stale: (project: string, part: ProjectPart) => void
  readonly turnEnded: (tabId: string, threadKey: string, outcome: TurnOutcome) => void
}

export class Sessions {
  private readonly sessions = new Map<string, Live>()
  private readonly parked = new Map<string, { readonly tabId: string; readonly live: Live }>()
  private readonly starting = new Map<string, Starting>()
  private readonly coalescer: DeltaCoalescer

  readonly handlers: Handlers<SessionMessage> = {
    "tab.move": ({ tabId, project }) => this.move(tabId, project),
    "session.send": ({ tabId, text, images = [], followUp, newWorktree = false }, reply) => this.sendTyped(tabId, { text, images }, { followUp, newWorktree }, reply),
    "session.interrupt": ({ tabId }) => this.interrupt(tabId),
    "session.forceStop": ({ tabId }) => this.forceStop(tabId),
    "queue.send": ({ tabId, id }) => this.sendQueued(tabId, id),
    "queue.remove": ({ tabId, id }, reply) => this.removeQueued(tabId, id, reply),
    "queue.resume": ({ tabId }) => {
      this.queue.release(tabId)
      this.sendNextQueued(tabId)
    },
    "tasks.stop": ({ tabId, ids }) => this.stopTasks(tabId, ids),
    "permission.answer": ({ tabId, requestId, answer }) => this.answerPermission(tabId, requestId, answer),
    "question.answer": ({ tabId, requestId, answers }) => this.answerQuestion(tabId, requestId, answers),
  }

  constructor(
    private readonly store: Store,
    private readonly queue: Queue,
    private readonly turns: Turns,
    private readonly transcripts: Transcripts,
    private readonly hooks: SessionHooks,
    private readonly loopStore: LoopStore,
  ) {
    this.coalescer = new DeltaCoalescer(
      (tabId, event) => this.hooks.broadcast({ type: "session.event", tabId, event }),
      12,
      (tabId) => this.store.frontTab()?.id === tabId,
    )
  }

  flush(tabId: string) {
    this.coalescer.flush(tabId)
  }

  private async sendTyped(tabId: string, message: Message, { followUp, newWorktree }: { followUp?: FollowUp; newWorktree: boolean }, reply: Send) {
    const images = message.images ?? []
    const before = this.store.findTab(tabId)?.project
    const giveBack = (why: unknown, settled?: Unsent["settled"]) => {
      if (settled === "removed" || settled === "returned") throw why
      if (!settled) reply({ type: "session.unsent", tabId, text: message.text, images, newWorktree: newWorktree && this.store.findTab(tabId)?.project === before })
      else if (newWorktree) reply({ type: "worktree.waitEnded", tabId, again: false })
      throw why
    }
    try {
      checkImages(images)
      if (newWorktree && !this.starting.has(tabId)) this.requireUnstarted(tabId)
    } catch (error) {
      giveBack(error)
    }
    await this.send(tabId, message, followUp, newWorktree).catch((error) => {
      if (error instanceof Unsent) giveBack(error.cause, error.settled)
      throw error
    })
  }

  private async send(tabId: string, message: Message, followUp: FollowUp = "steer", newWorktree = false) {
    const running = this.sessions.get(tabId)?.session
    if (running?.busy && followUpFor(message.text, followUp) === "steer" && this.steers(tabId, running)) return running.steer!(message.text, message.images)
    if (running?.busy || this.starting.has(tabId)) return this.queue.add(tabId, message.text, message.images ?? [], !!this.starting.get(tabId)?.newWorktree)
    if (!newWorktree) return this.start(tabId, message)
    const queued = this.queue.addFirst(tabId, message.text, message.images ?? [])
    await this.start(tabId, queued).catch((error) => {
      if (error instanceof Unsent && !error.settled) this.queue.remove(tabId, queued.id)
      throw error
    })
  }

  private async start(tabId: string, message: Message) {
    const still = this.store.watch(tabId)
    const starting: Starting = { ...message }
    const current = () => still() && this.starting.get(tabId) === starting
    let handed = false
    try {
      this.requireFolder(tabId)
      if (starting.newWorktree) this.requireWorktreeAhead(tabId)
      this.starting.set(tabId, starting)
      if (starting.newWorktree) await this.moveIntoWorktree(tabId, starting, current)
      const checkpoint = current() ? this.turns.begin(tabId) : undefined
      const skills = this.hooks.skills
      const isSlash = starting.text.trimStart().startsWith("/")
      const warmSkills = () => (skills ? skills.catalog(this.store.projectOf(tabId)) : undefined)
      const warmup = current() && skills && (isSlash || !this.sessions.has(tabId)) ? warmSkills() : undefined
      await Promise.all([checkpoint, warmup])
      let withSkill = starting.text
      if (isSlash && current() && skills) {
        withSkill = await expandSkill(skills, this.store.projectOf(tabId), starting.text)
      }
      const sending = current() ? await this.withContext(tabId, withSkill) : withSkill
      if (!current()) throw new ThreadGone()
      if (!this.sessions.has(tabId) && !warmup && skills) {
        await warmSkills()
        if (!current()) throw new ThreadGone()
      }
      const { id, text, images = [] } = starting
      if (id && !this.queue.has(tabId, id)) {
        this.starting.delete(tabId)
        return this.sendNextQueued(tabId)
      }
      if (this.sessions.get(tabId)?.session.busy) return void (id || this.queue.add(tabId, text, images, false))
      const { session } = this.live(this.store.tab(tabId))
      handed = true
      if (id) this.queue.remove(tabId, id)
      session.send(sending, images)
    } catch (error) {
      if (still() && !starting.settled) this.queue.hold(tabId)
      const waits = !current() && !!starting.id && this.queue.keeps(tabId, starting.id)
      throw handed ? error : new Unsent(error, starting.settled ?? (waits ? "waits" : undefined))
    } finally {
      if (this.starting.get(tabId) === starting) this.starting.delete(tabId)
    }
    void this.turns.recordBranch(tabId)
  }

  private async withContext(tabId: string, text: string) {
    // Control commands (/compact, /clear) must stay at column 0.
    if (isSlashCommand(text)) return text
    const row = this.store.threadRow(tabId)
    const { handoff, sessionId } = this.store.thread(tabId)
    if (handoff && !sessionId) {
      const sourceAgent = this.transcripts.handoffSourceAgent(handoff)
      return handoffPrompt(await this.transcripts.handedOver(tabId), this.hooks.agents.get(sourceAgent).name, text)
    }
    if (!row?.replayReason) return text
    return continuationPrompt(await this.transcripts.read(tabId), row.replayReason, text)
  }

  async pause<T>(tabId: string, work: () => Promise<T>): Promise<T> {
    const pause: Starting = { text: "" }
    this.starting.set(tabId, pause)
    try {
      return await work()
    } finally {
      if (this.starting.get(tabId) === pause) this.starting.delete(tabId)
      this.sendNextQueued(tabId)
    }
  }

  private async moveIntoWorktree(tabId: string, message: Starting, current: () => boolean) {
    const hookFailed = (detail: string) => this.hooks.broadcast({ type: "error", message: "The worktree was made, but the repo’s post-checkout hook failed in it", detail })
    const folder = await createWorktree(this.store.projectOf(tabId), message.text, hookFailed)
    const why = message.settled === "removed" ? "you removed it" : "its thread left the tab first"
    if (!current()) throw new Error(`The message was not sent, since ${why}. The worktree made for it stays, at ${folder}.`)
    this.closeSession(tabId)
    this.store.moveTab(tabId, folder)
    this.queue.worktreeMade(tabId)
    message.newWorktree = false
  }

  private move(tabId: string, project: string) {
    this.requireUnstarted(tabId)
    this.closeSession(tabId)
    this.store.moveTab(tabId, project)
  }

  private requireUnstarted(tabId: string) {
    this.store.tab(tabId)
    if (this.store.threadKeyOf(tabId)) throw new Error("A plugin's thread stays in the folder its key belongs to.")
    if (this.started(tabId) || this.starting.has(tabId)) throw new Error("A tab can change its project only before its thread starts.")
  }

  private requireFolder(tabId: string) {
    const { project } = this.store.tab(tabId)
    if (!isProjectFolder(project)) throw new Error(`The message was not sent, since the tab’s folder ${project} is gone. Open the project again where it is now.`)
  }

  private requireWorktreeAhead(tabId: string) {
    if (this.started(tabId)) throw new Error("The message was to start a thread in a new worktree, but the tab’s thread has already started. Edit the message to send it here.")
  }

  private started(tabId: string) {
    const { sessionId, handoff } = this.store.thread(tabId)
    return !!sessionId || !!handoff || !!this.sessions.get(tabId)?.session.busy
  }

  private async sendQueued(tabId: string, id: string) {
    const queued = this.queue.get(tabId).find((message) => message.id === id)
    if (!queued || this.starting.has(tabId)) return
    if (queued.newWorktree) this.requireWorktreeAhead(tabId)
    const running = this.sessions.get(tabId)?.session
    if (!running?.busy) return this.start(tabId, queued).catch((error) => Promise.reject(error instanceof Unsent ? error.cause : error))
    if (!this.steers(tabId, running)) return
    const text = this.hooks.skills ? await expandSkill(this.hooks.skills, this.store.projectOf(tabId), queued.text) : queued.text
    if (this.sessions.get(tabId)?.session !== running || !running.busy || !this.steers(tabId, running)) return
    running.steer!(text, queued.images)
    this.queue.remove(tabId, id)
  }

  private removeQueued(tabId: string, id: string, reply: Send) {
    const removed = this.queue.get(tabId).find((message) => message.id === id)
    this.queue.remove(tabId, id)
    const starting = this.starting.get(tabId)
    const going = starting?.id === id
    if (!removed?.newWorktree || (starting?.newWorktree && !going)) return
    reply({ type: "worktree.waitEnded", tabId, again: true })
    if (!going) return
    starting.settled = "removed"
    this.starting.delete(tabId)
    this.sendNextQueued(tabId)
  }

  private sendNextQueued(tabId: string) {
    if (this.starting.has(tabId) || this.sessions.get(tabId)?.session.busy) return
    const next = this.queue.next(tabId)
    if (next) this.start(tabId, next).catch((error) => this.hooks.broadcast({ type: "error", message: "Comet could not send a queued message", detail: errorMessage(error) }))
  }

  private interrupt(tabId: string) {
    const live = this.sessions.get(tabId)
    live?.handoffs.stop()
    return live?.session.interrupt()
  }

  private forceStop(tabId: string) {
    if (this.sessions.get(tabId)?.session.forceStop()) this.close(tabId)
  }

  private async stopTasks(tabId: string, ids: readonly string[]) {
    const live = this.sessions.get(tabId)
    if (!live) return
    const rest = ids.filter((id) => !live.handoffs.stopTask(id))
    if (rest.length) await live.session.stopTasks?.(rest)
  }

  private answerPermission(tabId: string, requestId: string, answer: PermissionAnswer) {
    const live = this.sessions.get(tabId)
    if (live && !live.handoffs.answerPermission(requestId, answer)) live.session.answerPermission(requestId, answer)
  }

  private answerQuestion(tabId: string, requestId: string, answers: Readonly<Record<string, string>> | undefined) {
    const live = this.sessions.get(tabId)
    if (live && !live.handoffs.answerQuestion(requestId, answers)) live.session.answerQuestion(requestId, answers)
  }

  working(tabId: string): boolean {
    return !!this.sessions.get(tabId)?.session.busy || this.starting.has(tabId)
  }

  requireIdle(tabId: string, action: string) {
    if (this.working(tabId)) throw new Error(`Stop ${this.agent(tabId).name} before you ${action}.`)
  }

  restoreFiles(tabId: string, messageId: string) {
    return this.live(this.store.tab(tabId)).session.restoreFiles!(messageId)
  }

  rewindLive(tabId: string, messageId: string): Promise<Rewound> | undefined {
    const live = this.sessions.get(tabId)
    if (!live || !this.agent(tabId).features.includes("live-rewind")) return undefined
    return live.session.rewind!(messageId)
  }

  leaveAgent(tabId: string, left: TabInfo) {
    const live = this.sessions.get(tabId)
    if (live && !live.session.busy && live.agent !== this.store.agentOf(tabId)) this.closeSession(tabId)
    const row = this.store.threadRow(tabId)
    const { sessionId, agent = left.agent, handoff } = this.store.thread(tabId)
    if (live?.session.busy || this.starting.has(tabId)) {
      if (sessionId) this.hooks.broadcast({ type: "thread.session", tabId, sessionId, agent })
      return
    }
    if (sessionId && row && agent === left.agent) this.handOff(tabId, left, row)
    else if (handoff && !sessionId) this.redirect(tabId, handoff)
  }

  private handOff(tabId: string, left: TabInfo, sourceRow: MirroredThreadMeta) {
    this.closeSession(tabId)
    const tab = this.store.tab(tabId)
    const nextId = this.loopStore.createThread({
      project: tab.project,
      branch: sourceRow.branch,
      pluginKey: sourceRow.pluginKey,
      threadStart: sourceRow.threadStartSha,
      turnFrom: sourceRow.turnFromSha,
      turnTo: sourceRow.turnToSha,
      handoff: {
        from: sourceRow.id,
        fromModel: left.model,
        ...(sourceRow.rewind ? { rewind: sourceRow.rewind } : {}),
      },
    })
    this.store.bindThread(tabId, nextId)
    void this.transcripts.show(tabId, this.hooks.broadcast)
  }

  private redirect(tabId: string, handoff: Handoff) {
    const source = this.transcripts.resolveHandoffSource(handoff.from)
    const sourceAgent = source?.driver ?? refAgent(handoff.from)
    if (sourceAgent === this.store.tab(tabId).agent) {
      const pendingId = this.store.threadIdOf(tabId)
      const targetId = source?.id ?? this.loopStore.ensureByNative(sourceAgent, refSession(handoff.from), this.store.projectOf(tabId))
      if (handoff.rewind) this.loopStore.updateThreadById(targetId, { rewind: handoff.rewind })
      this.store.bindThread(tabId, targetId)
      if (pendingId && pendingId !== targetId) this.loopStore.deleteById(pendingId)
    }
    void this.transcripts.show(tabId, this.hooks.broadcast)
  }

  configure(tab: TabInfo) {
    this.sessions
      .get(tab.id)
      ?.session.configure(tab)
      .catch((error) => this.hooks.broadcast({ type: "error", message: "Comet could not change how the thread runs", detail: errorMessage(error) }))
    const thread = this.store.thread(tab.id)
    if (thread.handoff && !thread.sessionId) void this.transcripts.show(tab.id, this.hooks.broadcast)
  }

  close(tabId: string) {
    this.closeSession(tabId)
    this.coalescer.drop(tabId)
    this.starting.delete(tabId)
    this.queue.hold(tabId)
  }

  closeSession(tabId: string) {
    this.coalescer.flush(tabId)
    const live = this.sessions.get(tabId)
    if (live) end(live)
    this.sessions.delete(tabId)
  }

  closeAll() {
    this.coalescer.close()
    this.starting.clear()
    for (const live of [...this.sessions.values(), ...[...this.parked.values()].map((parked) => parked.live)]) end(live)
  }

  async openKey(tabId: string, { key, title, prompt }: KeyedThread) {
    if (this.store.threadKeyOf(tabId) === key) return
    const { project } = this.store.tab(tabId)
    const starting = this.starting.get(tabId)
    this.park(tabId)
    const leavingId = this.store.threadIdOf(tabId)
    const leaving = this.store.thread(tabId)
    const hadQueue = this.queue.get(tabId).length > 0 || this.queue.held(tabId)
    if (!leaving.key) {
      this.returnQueue(tabId, starting)
      this.queue.clear(tabId, false)
    } else if (leavingId) {
      this.loopStore.setKeyedThread(project, leaving.key, leavingId)
      this.queue.moveToKey(tabId, project, leaving.key)
    }
    const id = keyedId(project, key)
    const parked = this.loopStore.takeKeyedThread(project, key)
    let comingId: string
    if (parked) {
      comingId = parked.id
      this.queue.restoreFromKey(project, key, tabId)
    } else {
      const shownElsewhere = this.store.findTabShowingKey(project, key)
      const otherId = shownElsewhere ? this.store.threadIdOf(shownElsewhere.id) : undefined
      comingId = otherId ?? this.loopStore.createThread({ project, pluginKey: key })
    }
    this.store.bindThread(tabId, comingId)
    const hasQueue = this.queue.get(tabId).length > 0 || this.queue.held(tabId)
    if (hadQueue || hasQueue) this.store.broadcastQueue(tabId)
    const still = this.store.watch(tabId)
    const live = this.rejoin(tabId, id)
    if (title) this.hooks.broadcast({ type: "tab.title", tabId, title })
    const items = await this.transcripts.read(tabId)
    if (!still()) return
    const running = live?.session.busy ?? false
    this.hooks.broadcast(this.transcripts.message(tabId, running && items.at(-1)?.type === "result" ? items.slice(0, -1) : items))
    if (running) this.hooks.broadcast({ type: "session.event", tabId, event: { kind: "status", busy: true } })
    for (const item of live?.handoffs.pending() ?? []) this.hooks.broadcast({ type: "session.event", tabId, event: { kind: "item", item } })
    this.transcripts.fillContext(tabId)
    if (!running) this.sendNextQueued(tabId)
    const coming = this.store.thread(tabId)
    if (!coming.sessionId && prompt) await this.send(tabId, { text: prompt }).catch((error) => { if (!(error instanceof Unsent && error.cause instanceof ThreadGone)) throw error })
  }

  private returnQueue(tabId: string, starting: Starting | undefined) {
    for (const { id, text, images = [] } of this.queue.get(tabId).toReversed()) {
      if (starting?.id === id) starting.settled = "returned"
      this.hooks.broadcast({ type: "session.unsent", tabId, text, images, newWorktree: false })
    }
  }

  private park(tabId: string) {
    const live = this.sessions.get(tabId)
    const key = this.store.threadKeyOf(tabId)
    this.starting.delete(tabId)
    if (!live?.session.busy || !key) return this.closeSession(tabId)
    this.sessions.delete(tabId)
    this.parked.set(keyedId(this.store.projectOf(tabId), key), { tabId, live })
  }

  private rejoin(tabId: string, id: string): Live | undefined {
    const back = this.parked.get(id)
    if (back?.tabId !== tabId) return undefined
    this.parked.delete(id)
    this.sessions.set(tabId, back.live)
    return back.live
  }

  private closeParked(live: Live) {
    for (const [id, parked] of this.parked) {
      if (parked.live !== live) continue
      this.parked.delete(id)
      end(live)
    }
  }

  private askMove(tabId: string, live: Live, dir: string): string {
    const project = this.store.projectOf(tabId)
    const to = isProjectFolder(dir) ? matchingFolder(project, dir) : undefined
    if (!to) throw new Error(`${dir} is not a checkout of this project's repo.`)
    live.move = samePath(to, project) ? undefined : to
    return to
  }

  private async moveThread(tabId: string, live: Live, lastMessage: () => string | undefined) {
    const to = live.move
    const row = this.store.threadRow(tabId)
    if (!to || !row?.nativeSessionId) return
    const startsOver = await this.turns.startIn(to)
    if (this.sessions.get(tabId) !== live || live.move !== to || live.session.busy || this.starting.has(tabId)) return
    live.move = undefined
    this.store.moveTab(tabId, to)
    const movedAt = lastMessage()
    this.loopStore.updateThreadById(row.id, { project: to, ...(movedAt ? { movedAtMsgId: movedAt } : {}) })
    this.store.updateThread(tabId, { ...startsOver, ...(movedAt ? { movedAt } : {}) })
    this.closeSession(tabId)
  }

  private agent(tabId: string): Driver {
    return this.hooks.agents.get(this.store.agentOf(tabId))
  }

  private steers(tabId: string, running: DriverSession) {
    return this.agent(tabId).features.includes("steer") && !running.refusesSteers
  }

  private live(tab: TabInfo): Live {
    const found = this.sessions.get(tab.id)
    if (found) return found
    const threadId = this.store.ensureThreadId(tab.id)
    const row = this.loopStore.getThreadById(threadId)!
    const { key, rewind, handoff } = this.store.thread(tab.id)
    const agent = this.agent(tab.id)
    const current = () => this.sessions.get(tab.id) === created
    const emit = this.follow(tab, key, () => created)
    const handoffs = this.hooks.delegations.open({
      project: tab.project,
      settings: () => this.store.findTab(tab.id) ?? tab,
      emit: (event) => current() && this.coalescer.push(tab.id, event),
    })
    const tools = this.hooks.tools.open([handoffs.tools, ...this.tools(tab, agent, key, () => created)])
    const replay = row.replayReason
    let handing = !row.nativeSessionId ? handoff : undefined
    let wasReplaying = !!replay
    let advertisedSessionId = publicSessionId(row)
    let advertisedAgent = row.driver
    const session = agent.open(tab.project, emit, {
      threadId,
      resume: replay ? undefined : row.nativeSessionId,
      ...(rewind ? { resumeAt: rewind.at, onResumedAt: () => current() && this.store.updateThread(tab.id, { rewind: undefined }) } : {}),
      settings: tab,
      tools: tools.server,
      onSessionId: (id) => {
        if (created.closing) return
        const changed = id !== advertisedSessionId || agent.id !== advertisedAgent
        advertisedSessionId = id
        advertisedAgent = agent.id
        const nextHandoff = handing ? { ...handing, toModel: tab.model } : undefined
        handing = undefined
        this.store.bindNativeSession(threadId, agent.id, id, tab.project, nextHandoff ? { handoff: nextHandoff } : undefined, changed)
        if (wasReplaying) {
          wasReplaying = false
          this.hooks.stale(tab.project, "threads")
        }
      },
      onSessionLost: () => {
        if (created.closing) return
        const currentRow = this.loopStore.getThreadById(threadId)
        const hadSession = !!currentRow?.nativeSessionId || !!advertisedSessionId
        advertisedSessionId = undefined
        const lostHandoff = currentRow?.handoff ? handOffAgain(currentRow.handoff) : undefined
        this.loopStore.updateThreadById(threadId, {
          nativeSessionId: null,
          rewind: null,
          ...(lostHandoff ? { handoff: lostHandoff } : {}),
        })
        if (current() && hadSession) this.hooks.broadcast({ type: "thread.session", tabId: tab.id })
      },
      onRenamed: (title) => {
        if (!current()) return
        this.store.renameTab(tab.id, title)
        this.hooks.broadcast({ type: "tab.title", tabId: tab.id, title })
      },
      onModeChanged: (permissionMode) => {
        if (!current()) return
        this.store.setTabMode(tab.id, permissionMode)
        this.hooks.broadcast({ type: "tab.mode", tabId: tab.id, permissionMode })
      },
      ...(movable(agent, key) ? { onMoved: (dir: string) => void (current() && this.askMove(tab.id, created, dir)) } : {}),
      onUnsent: (messages) => {
        const restored = messages.map((message) => ({ ...message, text: stripPromptWrappers(message.text) }))
        const shows = current() ? tab.id : this.store.saved.tabs.find((found) => found.project === tab.project && key && this.store.threadKeyOf(found.id) === key)?.id
        if (!shows) {
          if (key) this.queue.putFirstKeyed(tab.project, key, restored, created.closing ? true : undefined)
          return
        }
        this.queue.putFirst(shows, restored)
        if (created.closing) this.queue.hold(shows)
      },
    })
    const created: Live = { agent: agent.id, session, handoffs, tools }
    this.sessions.set(tab.id, created)
    return created
  }

  private follow(tab: TabInfo, key: string | undefined, live: () => Live) {
    const current = () => this.sessions.get(tab.id) === live()
    const turn = new TurnWatch()
    let summary: Promise<void> = Promise.resolve()
    return (event: ThreadEvent) => {
      const ended = turn.take(event)
      if (ended && key) this.hooks.turnEnded(tab.id, key, ended.outcome)
      if (ended) {
        if (this.store.frontTab()?.project === tab.project) {
          this.store.clearSpaceStale(tab.project)
          this.hooks.stale(tab.project, "space")
        } else {
          this.store.markSpaceStale(tab.project)
        }
      }
      if (!current()) {
        if (ended) this.closeParked(live())
        return
      }
      if (event.kind === "context") this.store.updateThread(tab.id, { context: event.reading ?? undefined })
      if (event.kind === "item" && event.item.type === "user" && !event.item.steered && !event.item.selfStarted) {
        this.turns.noteTurnStart(tab.id, event.item.id)
      }
      this.coalescer.push(tab.id, event.kind === "item" ? { ...event, item: unwrapUserItem(event.item) } : event)
      if (event.kind === "item" && event.item.type === "result" && turn.message) summary = this.turns.end(tab.id, turn.message, current, event.item.id)
      if (!ended) return
      if (ended.held) this.queue.hold(tab.id)
      void summary.then(async () => {
        if (!current()) return
        await this.moveThread(tab.id, live(), () => turn.lastMessage).catch((error) => this.hooks.broadcast({ type: "error", message: "Comet could not move the thread into the worktree", detail: errorMessage(error) }))
        if (!ended.held) this.sendNextQueued(tab.id)
      })
    }
  }

  private tools(tab: TabInfo, agent: Driver, key: string | undefined, live: () => Live): ToolGroup[] {
    const current = () => this.sessions.get(tab.id) === live()
    const shown = (message: CoreMessage) => {
      if (!current()) throw new Error("This thread is no longer on show in its tab, so Comet cannot open anything beside it.")
      this.hooks.broadcast(message)
    }
    return [
      ...(this.hooks.mcpGateway ? [mcpGatewayTools(this.hooks.mcpGateway, tab.project)] : []),
      ...(this.hooks.skills ? [skillTools(this.hooks.skills, tab.project, this.hooks.skills.cachedCatalog(tab.project))] : []),
      ...(movable(agent, key) ? [moveTools((dir) => this.askMove(tab.id, live(), dir))] : []),
      ...(agent.drawsVisuals ? [SHOW_TOOLS] : []),
      viewPaneTools({
        project: () => tab.project,
        changes: (scope) => this.turns.review(tab.id, scope),
        showFile: (path, line) => shown({ type: "file.show", tabId: tab.id, path, ...(line ? { line } : {}) }),
        showReview: (scope, path) => shown({ type: "review.show", tabId: tab.id, scope, ...(path ? { path } : {}) }),
      }),
    ]
  }
}

const movable = (agent: Driver, key: string | undefined) => !!agent.movesThreads && !key

const end = (live: Live) => {
  live.closing = true
  live.session.close()
  live.handoffs.close()
  live.tools.close()
}
