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

/** A session that runs a thread, with the work its agent hands to others and Comet's tools for it. */
interface Live {
  readonly agent: AgentId
  readonly session: DriverSession
  readonly handoffs: Handoffs
  readonly tools: SessionTools
  /** Where the thread moves once a turn ends, as its agent asked: another checkout of its repo. */
  move?: string
  /** Set as the session closes. What it hands back then is held, since no turn's end sends it. */
  closing?: boolean
}

/** A message for a tab's agent. One with an id waits in the queue, and leaves it as it goes out. */
interface Message {
  readonly text: string
  readonly images?: readonly ImageAttachment[]
  readonly id?: string
  /** Whether its thread first gets a worktree of its own. */
  readonly newWorktree?: boolean
}

/** A message about to go out. */
interface Starting extends Message {
  /** Whether the thread's worktree is still to be made. */
  newWorktree?: boolean
  /** Set once the user removed the message from the queue, or got it back as its thread left the tab. */
  settled?: "removed" | "returned"
}

/**
 * Why a message did not reach its agent, so the user gets it back. `cause` is what the user is told. With
 * `settled`, there is nothing to give back: the message still waits in its queue, or the app has heard of it.
 */
class Unsent extends Error {
  constructor(
    override readonly cause: unknown,
    readonly settled?: "waits" | Starting["settled"],
  ) {
    super(errorMessage(cause))
  }
}

/** Thrown when what a message was for is gone before it went out: its tab or its thread, or the user cleared or closed what it waited in. */
class ThreadGone extends Error {
  constructor() {
    super("The message was not sent, since its thread left the tab first.")
  }
}

export interface SessionHooks {
  readonly broadcast: Send
  readonly agents: Pick<Agents, "get" | "all"> & { readonly store?: LoopStore }
  /** Lets each session hand work to another agent. */
  readonly delegations: Pick<Delegations, "open">
  /** Gives each session Comet's tools over MCP. */
  readonly tools: Pick<ToolSessions, "open">
  /** Single warm external MCP pool and registry of `SKILL.md` skills. */
  readonly mcpGateway?: McpGateway
  readonly skills?: SkillsRegistry
  /** What was read about a project has changed, such as its branch and counts as a turn ends, so every client needs it again. */
  readonly stale: (project: string, part: ProjectPart) => void
  /** A turn ended in a plugin's thread, named by its full key, even while the thread was away from its tab. */
  readonly turnEnded: (tabId: string, threadKey: string, outcome: TurnOutcome) => void
}

/** What runs for each tab's thread: its agent's session, the messages sent into it, and where its thread moves next. */
export class Sessions {
  /** Each tab's session, once its thread has run a turn in this run of Comet. */
  private readonly sessions = new Map<string, Live>()
  /**
   * Sessions whose turn still runs in a thread a plugin switched the tab away from, by keyed id.
   * One rejoins its tab when the thread comes back, and closes once its turn ends while away.
   */
  private readonly parked = new Map<string, { readonly tabId: string; readonly live: Live }>()
  /**
   * The message each tab is about to send, while it waits for a worktree or a checkpoint, or what else a tab's
   * messages wait for. What is sent meanwhile is queued. Whatever ends or replaces the thread takes the entry
   * away, and the message then does not go out.
   */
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

  /** Flushes any throttled streaming delta for `tabId` immediately (e.g., when switching focus to it). */
  flush(tabId: string) {
    this.coalescer.flush(tabId)
  }

  /** Sends what the user typed. A message that does not reach the agent comes back. */
  private async sendTyped(tabId: string, message: Message, { followUp, newWorktree }: { followUp?: FollowUp; newWorktree: boolean }, reply: Send) {
    const images = message.images ?? []
    const before = this.store.findTab(tabId)?.project
    const giveBack = (why: unknown, settled?: Unsent["settled"]) => {
      if (settled === "removed" || settled === "returned") throw why
      // A tab that has moved is in its worktree. Sending again must not make another.
      if (!settled) reply({ type: "session.unsent", tabId, text: message.text, images, newWorktree: newWorktree && this.store.findTab(tabId)?.project === before })
      // The message waits in its queue, and asks for the worktree itself when it goes out.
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

  /**
   * Sends a message in a tab: into the running turn, into the queue while it must wait, or as a turn of its own.
   * A message whose worktree is to be made waits in the queue too, since that takes minutes in a repo with a slow hook.
   */
  private async send(tabId: string, message: Message, followUp: FollowUp = "steer", newWorktree = false) {
    const running = this.sessions.get(tabId)?.session
    // An agent or a turn that takes no message mid-turn queues it, whatever the user chose.
    if (running?.busy && followUpFor(message.text, followUp) === "steer" && this.steers(tabId, running)) return running.steer!(message.text, message.images)
    if (running?.busy || this.starting.has(tabId)) return this.queue.add(tabId, message.text, message.images ?? [], !!this.starting.get(tabId)?.newWorktree)
    if (!newWorktree) return this.start(tabId, message)
    const queued = this.queue.addFirst(tabId, message.text, message.images ?? [])
    await this.start(tabId, queued).catch((error) => {
      if (error instanceof Unsent && !error.settled) this.queue.remove(tabId, queued.id)
      throw error
    })
  }

  /**
   * Starts a turn with a message, once its worktree is made and the thread has the checkpoint its turns are
   * measured from. The message is for the thread the tab shows now, so it does not go out in another.
   */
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
      // Overlap initial skills scan with checkpoint capture when starting a fresh session or expanding a slash skill.
      const warmup = current() && skills && (isSlash || !this.sessions.has(tabId)) ? warmSkills() : undefined
      await Promise.all([checkpoint, warmup])
      let withSkill = starting.text
      if (isSlash && current() && skills) {
        withSkill = await expandSkill(skills, this.store.projectOf(tabId), starting.text)
      }
      const sending = current() ? await this.withContext(tabId, withSkill) : withSkill
      if (!current()) throw new ThreadGone()
      // If the live session closed during the awaits above, warm the skills catalog before opening a new one.
      if (!this.sessions.has(tabId) && !warmup && skills) {
        await warmSkills()
        if (!current()) throw new ThreadGone()
      }
      const { id, text, images = [] } = starting
      // The user took the message off the queue meanwhile, so what waits behind it goes out.
      if (id && !this.queue.has(tabId, id)) {
        this.starting.delete(tabId)
        return this.sendNextQueued(tabId)
      }
      // The agent started a turn of its own meanwhile, which the message waits for.
      if (this.sessions.get(tabId)?.session.busy) return void (id || this.queue.add(tabId, text, images, false))
      const { session } = this.live(this.store.tab(tabId))
      handed = true
      // An agent that fails from here on shows the message in the thread, so it leaves the queue either way.
      if (id) this.queue.remove(tabId, id)
      session.send(sending, images)
    } catch (error) {
      // What waited behind the message stays for the user to send.
      if (still() && !starting.settled) this.queue.hold(tabId)
      const waits = !current() && !!starting.id && this.queue.keeps(tabId, starting.id)
      throw handed ? error : new Unsent(error, starting.settled ?? (waits ? "waits" : undefined))
    } finally {
      if (this.starting.get(tabId) === starting) this.starting.delete(tabId)
    }
    void this.turns.recordBranch(tabId)
  }

  /** Prepends either cross-agent handoff history or same-agent mirror-backed continuation context for the session's first turn. */
  private async withContext(tabId: string, text: string) {
    // Control commands (e.g. /compact, /clear) run on the harness directly and must stay un-wrapped at column 0.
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

  /** Does something to a tab's thread that no message may go out during. What is sent meanwhile waits, then goes out. */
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

  /** Makes a worktree for a thread's first message and puts its tab there, with what else waits in it. */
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

  /** Moves a tab whose thread has not started into another folder. A thread's transcript, baseline and Review belong to its folder. */
  private move(tabId: string, project: string) {
    this.requireUnstarted(tabId)
    this.closeSession(tabId)
    this.store.moveTab(tabId, project)
  }

  /** A thread has a session only once its agent names it, so one whose first message is on its way, or one handed from another agent, counts as started too. */
  private requireUnstarted(tabId: string) {
    this.store.tab(tabId)
    if (this.store.threadKeyOf(tabId)) throw new Error("A plugin's thread stays in the folder its key belongs to.")
    if (this.started(tabId) || this.starting.has(tabId)) throw new Error("A tab can change its project only before its thread starts.")
  }

  /** Refuses a message for a tab whose folder was moved or deleted. Its agent and Git would fail there with an error that does not say why. */
  private requireFolder(tabId: string) {
    const { project } = this.store.tab(tabId)
    if (!isProjectFolder(project)) throw new Error(`The message was not sent, since the tab’s folder ${project} is gone. Open the project again where it is now.`)
  }

  /** Refuses a queued message that was to start its thread in a new worktree, when the thread has started where the tab is. */
  private requireWorktreeAhead(tabId: string) {
    if (this.started(tabId)) throw new Error("The message was to start a thread in a new worktree, but the tab’s thread has already started. Edit the message to send it here.")
  }

  private started(tabId: string) {
    const { sessionId, handoff } = this.store.thread(tabId)
    return !!sessionId || !!handoff || !!this.sessions.get(tabId)?.session.busy
  }

  /** Sends a queued message now. It stays queued while another is about to go out. */
  private async sendQueued(tabId: string, id: string) {
    const queued = this.queue.get(tabId).find((message) => message.id === id)
    if (!queued || this.starting.has(tabId)) return
    if (queued.newWorktree) this.requireWorktreeAhead(tabId)
    const running = this.sessions.get(tabId)?.session
    if (!running?.busy) return this.start(tabId, queued).catch((error) => Promise.reject(error instanceof Unsent ? error.cause : error))
    // An agent or a turn that takes no message mid-turn keeps it queued until the turn ends.
    if (!this.steers(tabId, running)) return
    // Send now is asked for outright, so even a slash command goes into the running turn.
    const text = this.hooks.skills ? await expandSkill(this.hooks.skills, this.store.projectOf(tabId), queued.text) : queued.text
    if (this.sessions.get(tabId)?.session !== running || !running.busy || !this.steers(tabId, running)) return
    running.steer!(text, queued.images)
    this.queue.remove(tabId, id)
  }

  /**
   * Takes a message off the queue. One whose worktree is being made does not go out, and the tab stays where it
   * is. Git finishes the worktree, and it stays, as the user is then told. The app hears at once that the tab
   * waits for no worktree, and asks for one again with the next message, as when the user edits this one.
   */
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

  /** Asks a tab's turn to stop, and with it the work its agent handed to others. */
  private interrupt(tabId: string) {
    const live = this.sessions.get(tabId)
    live?.handoffs.stop()
    return live?.session.interrupt()
  }

  /** Ends a turn that did not stop when asked. Its session closes, and the next message starts a new one on the thread. */
  private forceStop(tabId: string) {
    if (this.sessions.get(tabId)?.session.forceStop()) this.close(tabId)
  }

  /** Stops work in a tab by the ids its thread shows it under. A task handed to another agent stops there, and its session stops the rest. */
  private async stopTasks(tabId: string, ids: readonly string[]) {
    const live = this.sessions.get(tabId)
    if (!live) return
    const rest = ids.filter((id) => !live.handoffs.stopTask(id))
    if (rest.length) await live.session.stopTasks?.(rest)
  }

  /** Answers a request in a tab's thread. A request of work handed to another agent goes to that agent. */
  private answerPermission(tabId: string, requestId: string, answer: PermissionAnswer) {
    const live = this.sessions.get(tabId)
    if (live && !live.handoffs.answerPermission(requestId, answer)) live.session.answerPermission(requestId, answer)
  }

  private answerQuestion(tabId: string, requestId: string, answers: Readonly<Record<string, string>> | undefined) {
    const live = this.sessions.get(tabId)
    if (live && !live.handoffs.answerQuestion(requestId, answers)) live.session.answerQuestion(requestId, answers)
  }

  /** Whether a tab's agent runs a turn, or its session is starting. */
  working(tabId: string): boolean {
    return !!this.sessions.get(tabId)?.session.busy || this.starting.has(tabId)
  }

  requireIdle(tabId: string, action: string) {
    if (this.working(tabId)) throw new Error(`Stop ${this.agent(tabId).name} before you ${action}.`)
  }

  /** Restores the files a tab's agent changed with its tools from a message on. */
  restoreFiles(tabId: string, messageId: string) {
    return this.live(this.store.tab(tabId)).session.restoreFiles!(messageId)
  }

  /**
   * Rewinds a tab's open session in place, when its agent can, so what the session runs goes on. Undefined
   * when the tab has no open session or its agent cannot.
   */
  rewindLive(tabId: string, messageId: string): Promise<Rewound> | undefined {
    const live = this.sessions.get(tabId)
    if (!live || !this.agent(tabId).features.includes("live-rewind")) return undefined
    return live.session.rewind!(messageId)
  }

  /**
   * Follows a tab that moved from the agent `left` names to another. An idle session on another agent than the
   * thread's closes, as after a first turn that failed. A started thread is handed to the tab's agent. A turn that
   * runs goes on, and its thread keeps its agent: the tab hears which once the agent names the session, or now
   * if it has, and follows it back.
   */
  leaveAgent(tabId: string, left: TabInfo) {
    const live = this.sessions.get(tabId)
    if (live && !live.session.busy && live.agent !== this.store.agentOf(tabId)) this.closeSession(tabId)
    const row = this.store.threadRow(tabId)
    const { sessionId, agent = left.agent, handoff } = this.store.thread(tabId)
    if (live?.session.busy || this.starting.has(tabId)) {
      if (sessionId) this.hooks.broadcast({ type: "thread.session", tabId, sessionId, agent })
      return
    }
    // A thread already on another agent than the one the app left is not what the user moved.
    if (sessionId && row && agent === left.agent) this.handOff(tabId, left, row)
    else if (handoff && !sessionId) this.redirect(tabId, handoff)
  }

  /**
   * Hands a tab's idle thread to the agent its tab names now. The session closes. The thread shows the turns so
   * far, and its next message opens a session on the new agent and carries them.
   */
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

  /** Sends a thread waiting for its first turn on another agent to the agent its tab names now. Back on the agent it came from, it goes on in the session it had there. */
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

  /** Changes how a tab's running session runs. One that starts later takes its tab's settings then. A thread waiting for its first turn on another agent shows the model it goes to. */
  configure(tab: TabInfo) {
    this.sessions
      .get(tab.id)
      ?.session.configure(tab)
      .catch((error) => this.hooks.broadcast({ type: "error", message: "Comet could not change how the thread runs", detail: errorMessage(error) }))
    const thread = this.store.thread(tab.id)
    if (thread.handoff && !thread.sessionId) void this.transcripts.show(tab.id, this.hooks.broadcast)
  }

  /** Ends what runs for a tab's thread, and a message about to go out in it with it. What waits, and what the agent has not read, stays for the user to send. */
  close(tabId: string) {
    this.closeSession(tabId)
    this.coalescer.drop(tabId)
    this.starting.delete(tabId)
    this.queue.hold(tabId)
  }

  /**
   * Closes a tab's session while the tab still has it, so the tab's queue takes what its agent has not read. A
   * message about to go out opens another, on the agent and in the folder the tab has then.
   */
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

  /**
   * Shows the thread for `key` in a tab, as a plugin asked. A key that led to a thread before resumes
   * it. A new one starts empty and, given a prompt, sends it.
   */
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
      // The thread leaving keeps everything under its key in LoopStore.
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
    // Back before the transcript is read, so a message sent meanwhile finds the turn that runs.
    const live = this.rejoin(tabId, id)
    if (title) this.hooks.broadcast({ type: "tab.title", tabId, title })
    const items = await this.transcripts.read(tabId)
    // Another key may have taken the tab while the transcript was read.
    if (!still()) return
    // A transcript read mid-turn closes that turn with a result timed to its last reply. The turn is still running, so its result is left for the live one.
    const running = live?.session.busy ?? false
    this.hooks.broadcast(this.transcripts.message(tabId, running && items.at(-1)?.type === "result" ? items.slice(0, -1) : items))
    if (running) this.hooks.broadcast({ type: "session.event", tabId, event: { kind: "status", busy: true } })
    // A task's request that came while the thread was away still waits for the user.
    for (const item of live?.handoffs.pending() ?? []) this.hooks.broadcast({ type: "session.event", tabId, event: { kind: "item", item } })
    this.transcripts.fillContext(tabId)
    // A queue whose turn ended while the thread was away sends its next message now.
    if (!running) this.sendNextQueued(tabId)
    // A new thread starts with the plugin's prompt. A newer key that took the tab during the send has its
    // own prompt, so this one goes unsaid.
    const coming = this.store.thread(tabId)
    if (!coming.sessionId && prompt) await this.send(tabId, { text: prompt }).catch((error) => { if (!(error instanceof Unsent && error.cause instanceof ThreadGone)) throw error })
  }

  /**
   * Gives what waits in a tab's own thread back to the composer, as a plugin's thread takes the tab. Nothing
   * keeps that queue. The app puts each message before what the composer holds, so the last goes first.
   */
  private returnQueue(tabId: string, starting: Starting | undefined) {
    for (const { id, text, images = [] } of this.queue.get(tabId).toReversed()) {
      if (starting?.id === id) starting.settled = "returned"
      this.hooks.broadcast({ type: "session.unsent", tabId, text, images, newWorktree: false })
    }
  }

  /**
   * Moves a tab's session aside when a plugin switches the tab to another thread. A turn still running goes
   * on, out of sight, so switching conversations never stops the agent. An idle session closes.
   */
  private park(tabId: string) {
    const live = this.sessions.get(tabId)
    const key = this.store.threadKeyOf(tabId)
    this.starting.delete(tabId)
    if (!live?.session.busy || !key) return this.closeSession(tabId)
    this.sessions.delete(tabId)
    this.parked.set(keyedId(this.store.projectOf(tabId), key), { tabId, live })
  }

  /** Gives a tab back the session that kept running while its thread was away, if one did. */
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

  /**
   * Notes that a tab's thread moves into another checkout of its repo, `dir`, once its turn ends. A move
   * back to the tab's own folder cancels one. Returns the folder in that checkout that matches the tab's.
   */
  private askMove(tabId: string, live: Live, dir: string): string {
    const project = this.store.projectOf(tabId)
    const to = isProjectFolder(dir) ? matchingFolder(project, dir) : undefined
    if (!to) throw new Error(`${dir} is not a checkout of this project's repo.`)
    live.move = samePath(to, project) ? undefined : to
    return to
  }

  /**
   * Moves a tab's thread into the folder its agent asked for, once a turn has ended. The next turn resumes it
   * there. `lastMessage` is the message of the last turn that ran in the old folder.
   */
  private async moveThread(tabId: string, live: Live, lastMessage: () => string | undefined) {
    const to = live.move
    const row = this.store.threadRow(tabId)
    if (!to || !row?.nativeSessionId) return
    const startsOver = await this.turns.startIn(to)
    // While Git ran, the tab may have closed or taken another thread, or its agent may have asked for another
    // folder. A message may also have come in, and its turn's end moves the thread.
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
    // A closed session may still deliver a message. It no longer speaks for the tab, so it is ignored.
    const current = () => this.sessions.get(tab.id) === created
    const emit = this.follow(tab, key, () => created)
    const handoffs = this.hooks.delegations.open({
      project: tab.project,
      settings: () => this.store.findTab(tab.id) ?? tab,
      // A task's events show only while its session's thread does.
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
      // The thread keeps its immutable `threadId` in `LoopStore` and binds its native session ID in place.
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
      // A lost session is dropped with the rewind that waited on it, so neither comes back after a restart. The thread keeps its
      // agent. A handed-off thread waits to be handed over again, so its next message carries the turns before.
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
      // The app names the tab locally too; core already persisted the title.
      onRenamed: (title) => {
        if (!current()) return
        this.store.renameTab(tab.id, title)
        this.hooks.broadcast({ type: "tab.title", tabId: tab.id, title })
      },
      // The app sets the tab's mode locally too; core already persisted it.
      onModeChanged: (permissionMode) => {
        if (!current()) return
        this.store.setTabMode(tab.id, permissionMode)
        this.hooks.broadcast({ type: "tab.mode", tabId: tab.id, permissionMode })
      },
      ...(movable(agent, key) ? { onMoved: (dir: string) => void (current() && this.askMove(tab.id, created, dir)) } : {}),
      onUnsent: (messages) => {
        const restored = messages.map((message) => ({ ...message, text: stripPromptWrappers(message.text) }))
        // Another tab may show a thread that was parked here.
        const shows = current() ? tab.id : this.store.saved.tabs.find((found) => found.project === tab.project && key && this.store.threadKeyOf(found.id) === key)?.id
        // A parked thread keeps its queue under its key in LoopStore.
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

  /** Takes a session's events: shows them while it runs the tab's thread, and ends each turn. The session is made after its events are taken. */
  private follow(tab: TabInfo, key: string | undefined, live: () => Live) {
    const current = () => this.sessions.get(tab.id) === live()
    const turn = new TurnWatch()
    // The summary of the turn that ended last, while it is being made.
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
        // A parked session's turn ended while its thread was away. Nothing shows it, so it closes. Its transcript keeps the turn.
        if (ended) this.closeParked(live())
        return
      }
      if (event.kind === "context") this.store.updateThread(tab.id, { context: event.reading ?? undefined })
      if (event.kind === "item" && event.item.type === "user" && !event.item.steered && !event.item.selfStarted) {
        this.turns.noteTurnStart(tab.id, event.item.id)
      }
      // The thread shows the user's message without any handoff transcript or expanded skill prefix.
      this.coalescer.push(tab.id, event.kind === "item" ? { ...event, item: unwrapUserItem(event.item) } : event)
      if (event.kind === "item" && event.item.type === "result" && turn.message) summary = this.turns.end(tab.id, turn.message, current, event.item.id)
      if (!ended) return
      // A stop or a failure holds the queue at once. A Force stop closes the session right after, before the summary below is made.
      if (ended.held) this.queue.hold(tab.id)
      // The next queued turn starts from the checkpoint this one ends on, so it waits for it.
      void summary.then(async () => {
        if (!current()) return
        await this.moveThread(tab.id, live(), () => turn.lastMessage).catch((error) => this.hooks.broadcast({ type: "error", message: "Comet could not move the thread into the worktree", detail: errorMessage(error) }))
        if (!ended.held) this.sendNextQueued(tab.id)
      })
    }
  }

  /** Comet's own tools for a session, besides handing work to another agent. */
  private tools(tab: TabInfo, agent: Driver, key: string | undefined, live: () => Live): ToolGroup[] {
    const current = () => this.sessions.get(tab.id) === live()
    // A parked thread is off its tab, so what its agent opens would show beside another thread.
    const shown = (message: CoreMessage) => {
      if (!current()) throw new Error("This thread is no longer on show in its tab, so Comet cannot open anything beside it.")
      this.hooks.broadcast(message)
    }
    return [
      ...(this.hooks.mcpGateway ? [mcpGatewayTools(this.hooks.mcpGateway, tab.project)] : []),
      ...(this.hooks.skills ? [skillTools(this.hooks.skills, tab.project, this.hooks.skills.cachedCatalog(tab.project))] : []),
      ...(movable(agent, key) ? [moveTools((dir) => this.askMove(tab.id, live(), dir))] : []),
      // A thread that would show the call as a step never hears of the tool, so its agent writes the data out.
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

/** Whether a thread can move into another checkout. A plugin's thread stays in the folder its key belongs to. */
const movable = (agent: Driver, key: string | undefined) => !!agent.movesThreads && !key

const end = (live: Live) => {
  live.closing = true
  live.session.close()
  live.handoffs.close()
  live.tools.close()
}
