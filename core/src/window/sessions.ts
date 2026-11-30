import type { TurnOutcome } from "@comet/plugin"
import { followUpFor, type CoreMessage, type FollowUp, type ImageAttachment, type PermissionAnswer, type ProjectPart, type TabInfo, type ThreadEvent } from "@comet/protocol"
import type { Agent, AgentSession } from "../agents/agent"
import type { Agents } from "../agents/registry"
import type { Delegations, Handoffs } from "../delegate/delegations"
import { errorMessage } from "../errors"
import type { Handlers, Send } from "../handlers"
import { checkImages } from "../images"
import type { KeyedThread } from "../plugins/plugins"
import { isProjectFolder } from "../project-path"
import { moveTools } from "../tools/move"
import type { SessionTools, ToolSessions } from "../tools/sessions"
import type { ToolGroup } from "../tools/tool"
import { viewPaneTools } from "../tools/view-pane"
import { TurnWatch } from "../turn"
import { SHOW_TOOLS } from "../visuals/show"
import { createWorktree, matchingFolder, removeWorktree, samePath } from "../worktrees"
import type { Queue } from "./queue"
import { keyedId, threadRef, type TabThread } from "./state"
import type { Store } from "./store"
import type { Transcripts } from "./transcripts"
import { ThreadMoved, type Turns } from "./turns"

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
  readonly session: AgentSession
  readonly handoffs: Handoffs
  readonly tools: SessionTools
}

export interface SessionHooks {
  readonly broadcast: Send
  /** The agents that run the tabs' threads. */
  readonly agents: Pick<Agents, "get" | "all">
  /** Lets each session hand work to another agent. */
  readonly delegations: Pick<Delegations, "open">
  /** Gives each session Comet's tools over MCP. */
  readonly tools: Pick<ToolSessions, "open">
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
  /** Where each tab's thread moves when its running turn ends, as its agent asked: another checkout of its repo. */
  private readonly moves = new Map<string, string>()

  /** Tabs whose first message is on its way: what it waits for before its session starts. Such a tab stays in its folder. */
  private readonly starting = new Map<string, "checkpoint" | "worktree">()

  readonly handlers: Handlers<SessionMessage> = {
    "tab.move": ({ tabId, project }) => this.move(tabId, project),
    "session.send": ({ tabId, text, images = [], followUp, newWorktree }, reply) =>
      newWorktree ? this.sendInWorktree(tabId, text, images, reply) : this.send(tabId, text, checkImages(images), followUp),
    "session.interrupt": ({ tabId }) => this.interrupt(tabId),
    "session.forceStop": ({ tabId }) => this.forceStop(tabId),
    "queue.send": ({ tabId, id }) => this.sendQueued(tabId, id),
    "queue.remove": ({ tabId, id }) => this.queue.remove(tabId, id),
    "queue.resume": ({ tabId }) => {
      this.queue.release(tabId)
      this.sendNextQueued(tabId)
    },
    "tasks.stop": ({ tabId, ids }) => this.sessions.get(tabId)?.session.stopTasks?.(ids),
    "permission.answer": ({ tabId, requestId, answer }) => this.answerPermission(tabId, requestId, answer),
    "question.answer": ({ tabId, requestId, answers }) => this.answerQuestion(tabId, requestId, answers),
  }

  constructor(
    private readonly store: Store,
    private readonly queue: Queue,
    private readonly turns: Turns,
    private readonly transcripts: Transcripts,
    private readonly hooks: SessionHooks,
  ) {}

  /**
   * Sends a message in a tab. A thread's first turn takes a checkpoint of the project first, and later
   * turns start from where the turn before ended. A plugin may move the tab to another thread during the
   * checkpoint. The message then belongs to no thread the tab shows, so it is not sent.
   */
  async send(tabId: string, text: string, images: readonly ImageAttachment[] = [], followUp: FollowUp = "steer") {
    const running = this.sessions.get(tabId)?.session
    if (running?.busy) {
      // An agent that cannot take a message mid-turn queues it, whatever the user chose.
      if (followUpFor(text, followUp) === "steer" && this.steers(tabId)) return running.steer!(text, images)
      return this.queue.add(tabId, text, images)
    }
    // The tab leaves its folder once its worktree is made, so a message waits until the first one has gone out.
    if (this.starting.get(tabId) === "worktree") return this.queue.add(tabId, text, images)
    const tab = this.store.tab(tabId)
    // Only a first message waits, so two sent at once later on never both find the session idle.
    const baseline = this.turns.begin(tabId)
    if (baseline) await this.start(tabId, "checkpoint", baseline)
    this.live(tab).session.send(text, images)
    void this.turns.recordBranch(tabId)
  }

  /** Sends a thread's first message from a new worktree, named from it. A worktree that cannot be made gives the message back. */
  private async sendInWorktree(tabId: string, text: string, images: readonly ImageAttachment[], reply: Send) {
    if (this.starting.get(tabId) === "worktree") return this.queue.add(tabId, text, images)
    try {
      checkImages(images)
      this.requireUnstarted(tabId)
      const made = await this.start(tabId, "worktree", createWorktree(this.store.projectOf(tabId), text))
      // The tab may have closed, or a plugin may have started a thread in it, while Git ran.
      try {
        this.move(tabId, made)
      } catch (error) {
        await removeWorktree(made)
        throw error
      }
    } catch (error) {
      this.queue.hold(tabId)
      reply({ type: "session.unsent", tabId, text, images })
      throw error
    }
    await this.send(tabId, text, images)
  }

  /** Waits for what a tab's first message needs, as one that starts. */
  private async start<T>(tabId: string, wait: "checkpoint" | "worktree", needed: Promise<T>): Promise<T> {
    this.starting.set(tabId, wait)
    try {
      return await needed
    } finally {
      this.starting.delete(tabId)
    }
  }

  /** Moves a tab whose thread has not started into another folder. A thread's transcript, baseline and Review belong to its folder. */
  private move(tabId: string, project: string) {
    this.requireUnstarted(tabId)
    this.close(tabId)
    this.store.moveTab(tabId, project)
  }

  /** A thread has a session only once its agent names it, so one whose first message is on its way counts as started too. */
  private requireUnstarted(tabId: string) {
    this.store.tab(tabId)
    if (this.store.thread(tabId).sessionId || this.starting.has(tabId) || this.sessions.get(tabId)?.session.busy) throw new Error("A tab can change its project only before its thread starts.")
  }

  /** Sends a queued message now: into the running turn, or as a turn of its own. */
  private async sendQueued(tabId: string, id: string) {
    const queued = this.queue.get(tabId).find((message) => message.id === id)
    if (!queued) return
    const running = this.sessions.get(tabId)?.session
    // An agent that cannot take a message mid-turn keeps it queued until the turn ends.
    if (running?.busy && !this.steers(tabId)) return
    this.queue.remove(tabId, id)
    // Send now is asked for outright, so even a slash command goes into the running turn.
    if (running?.busy) return running.steer!(queued.text, queued.images)
    await this.send(tabId, queued.text, queued.images)
  }

  /** Starts the next queued message as its own turn, unless a turn runs or the queue is held. */
  private sendNextQueued(tabId: string) {
    if (this.sessions.get(tabId)?.session.busy) return
    const next = this.queue.take(tabId)
    if (next) this.send(tabId, next.text, next.images).catch((error) => this.hooks.broadcast({ type: "error", message: "Comet could not send a queued message", detail: errorMessage(error) }))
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

  /** Answers a request in a tab's thread. A request of work handed to another agent goes to that agent. */
  private answerPermission(tabId: string, requestId: string, answer: PermissionAnswer) {
    const live = this.sessions.get(tabId)
    if (live && !live.handoffs.answerPermission(requestId, answer)) live.session.answerPermission(requestId, answer)
  }

  private answerQuestion(tabId: string, requestId: string, answers: Readonly<Record<string, string>> | undefined) {
    const live = this.sessions.get(tabId)
    if (live && !live.handoffs.answerQuestion(requestId, answers)) live.session.answerQuestion(requestId, answers)
  }

  /** Refuses an action on a tab's thread while its turn runs. */
  requireIdle(tabId: string, action: string) {
    if (this.sessions.get(tabId)?.session.busy) throw new Error(`Stop ${this.agent(tabId).name} before you ${action}.`)
  }

  /** Restores the files a tab's agent changed with its tools from a message on. */
  restoreFiles(tabId: string, messageId: string) {
    return this.live(this.store.tab(tabId)).session.restoreFiles!(messageId)
  }

  /** Changes how a tab's running session runs. One that starts later takes its tab's settings then. */
  configure(tab: TabInfo) {
    this.sessions
      .get(tab.id)
      ?.session.configure(tab)
      .catch((error) => this.hooks.broadcast({ type: "error", message: "Comet could not change how the thread runs", detail: errorMessage(error) }))
  }

  /** Closes a tab's session. A move it asked for goes with it, since the move waits for its turn to end. */
  close(tabId: string) {
    const live = this.sessions.get(tabId)
    if (live) end(live)
    this.sessions.delete(tabId)
    this.moves.delete(tabId)
  }

  closeAll() {
    for (const live of [...this.sessions.values(), ...[...this.parked.values()].map((parked) => parked.live)]) end(live)
  }

  /**
   * Shows the thread for `key` in a tab, as a plugin asked. A key that led to a thread before resumes
   * it. A new one starts empty and, given a prompt, sends it.
   */
  async openKey(tabId: string, { key, title, prompt }: KeyedThread) {
    const leaving = this.store.thread(tabId)
    if (leaving.key === key) return
    const { project } = this.store.tab(tabId)
    this.park(tabId)
    // The thread leaving keeps everything under its key, and the one coming takes back what it kept.
    const id = keyedId(project, key)
    const { [id]: kept, ...keyed } = this.store.saved.keyed
    const coming = kept ?? this.shownElsewhere(project, key) ?? { key }
    this.store.update({ keyed: leaving.key ? { ...keyed, [keyedId(project, leaving.key)]: leaving } : keyed })
    this.store.setThread(tabId, coming)
    if (title) this.hooks.broadcast({ type: "tab.title", tabId, title })
    const items = await this.transcripts.read(tabId)
    // Another key may have taken the tab while the transcript was read.
    if (this.store.threadKeyOf(tabId) !== key) return
    const live = this.rejoin(tabId, id)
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
    if (!coming.sessionId && prompt) await this.send(tabId, prompt).catch((error) => { if (!(error instanceof ThreadMoved)) throw error })
  }

  /** The thread for a key that another tab shows, so a second tab opening the key resumes the same session. */
  private shownElsewhere(project: string, key: string): TabThread | undefined {
    const { tabs } = this.store.saved
    const tab = tabs.find((found) => found.project === project && this.store.threadKeyOf(found.id) === key)
    const shown = tab && this.store.thread(tab.id)
    return shown?.sessionId ? { key, sessionId: shown.sessionId, agent: shown.agent } : undefined
  }

  /**
   * Moves a tab's session aside when a plugin switches the tab to another thread. A turn still running goes
   * on, out of sight, so switching conversations never stops the agent. An idle session closes.
   */
  private park(tabId: string) {
    const live = this.sessions.get(tabId)
    const key = this.store.threadKeyOf(tabId)
    if (!live) return
    this.sessions.delete(tabId)
    if (live.session.busy && key) this.parked.set(keyedId(this.store.projectOf(tabId), key), { tabId, live })
    else end(live)
  }

  /** Gives a tab back the session that kept running while its thread was away, if one did. */
  private rejoin(tabId: string, id: string): Live | undefined {
    const back = this.parked.get(id)
    if (back?.tabId !== tabId) return undefined
    this.parked.delete(id)
    // A message sent while the transcript was read opened a session of its own. The one that kept running takes its place.
    this.close(tabId)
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
  private askMove(tabId: string, dir: string): string {
    const project = this.store.projectOf(tabId)
    const to = isProjectFolder(dir) ? matchingFolder(project, dir) : undefined
    if (!to) throw new Error(`${dir} is not a checkout of this project's repo.`)
    if (samePath(to, project)) this.moves.delete(tabId)
    else this.moves.set(tabId, to)
    return to
  }

  /** Moves a tab's thread into the folder its agent asked for, after its turn, if it did. The next turn resumes the thread there. */
  private async moveThread(tabId: string, message: string | undefined, current: () => boolean) {
    const to = this.moves.get(tabId)
    this.moves.delete(tabId)
    const { sessionId } = this.store.thread(tabId)
    if (!to || !sessionId) return
    if (!isProjectFolder(to)) {
      this.hooks.broadcast({ type: "error", message: "Comet could not move the thread into the worktree", detail: `${to} is gone.` })
      return
    }
    const startsOver = await this.turns.startIn(to)
    // The tab may have closed, or taken another thread, while Git ran. One that took a message moves after its turn.
    if (!current()) return
    if (this.sessions.get(tabId)?.session.busy) return void this.moves.set(tabId, to)
    this.store.update({ moved: { ...this.store.saved.moved, [threadRef(this.store.agentOf(tabId), sessionId)]: to } })
    this.store.updateThread(tabId, { ...startsOver, ...(message ? { movedAt: message } : {}) })
    this.close(tabId)
    this.store.moveTab(tabId, to)
  }

  private agent(tabId: string): Agent {
    return this.hooks.agents.get(this.store.agentOf(tabId))
  }

  /** Whether a tab's agent takes a message into a running turn. */
  private steers(tabId: string) {
    return this.agent(tabId).features.includes("steer")
  }

  /** A tab's session, opened on the thread's agent when the tab has none. */
  private live(tab: TabInfo): Live {
    const found = this.sessions.get(tab.id)
    if (found) return found
    const { key, sessionId, rewind } = this.store.thread(tab.id)
    const agent = this.agent(tab.id)
    // A closed session may still deliver a message. It no longer speaks for the tab, so it is ignored.
    const current = () => this.sessions.get(tab.id) === created
    const emit = this.follow(tab, key, current, () => this.closeParked(created))
    const handoffs = this.hooks.delegations.open({
      project: tab.project,
      settings: () => this.store.findTab(tab.id) ?? tab,
      // A task's events show only while its session's thread does.
      emit: (event) => current() && this.hooks.broadcast({ type: "session.event", tabId: tab.id, event }),
    })
    const tools = this.hooks.tools.open([handoffs.tools, ...this.tools(tab, agent, key, current)])
    const saveSession = (change: Partial<TabThread>) => {
      if (current()) return this.store.updateThread(tab.id, change)
      // A parked thread keeps its session under its key, so coming back resumes it.
      const id = key && keyedId(tab.project, key)
      const { keyed } = this.store.saved
      if (id && keyed[id]) this.store.update({ keyed: { ...keyed, [id]: { ...keyed[id], ...change } } })
    }
    const session = agent.open(tab.project, emit, {
      resume: sessionId,
      ...(rewind ? { resumeAt: rewind.at, onResumedAt: () => current() && this.store.updateThread(tab.id, { rewind: undefined }) } : {}),
      settings: tab,
      tools: tools.server,
      // The thread belongs to the agent that started it from here on.
      onSessionId: (id) => saveSession({ sessionId: id, agent: agent.id }),
      // A lost session is dropped with the rewind that waited on it, so neither comes back after a restart. The thread keeps its agent.
      onSessionLost: () => saveSession({ sessionId: undefined, rewind: undefined }),
      // The app names the tab and saves it, as after a rename from Comet. A parked thread's tab shows another thread.
      onRenamed: (title) => current() && this.hooks.broadcast({ type: "tab.title", tabId: tab.id, title }),
      ...(movable(agent, key) ? { onMoved: (dir: string) => void (current() && this.askMove(tab.id, dir)) } : {}),
      onUnsent: (messages) => void (current() && this.queue.putFirst(tab.id, messages)),
    })
    const created: Live = { session, handoffs, tools }
    this.sessions.set(tab.id, created)
    return created
  }

  /** Takes a session's events: shows them while it runs the tab's thread, and ends each turn. `away` runs once a turn of a parked session ends. */
  private follow(tab: TabInfo, key: string | undefined, current: () => boolean, away: () => void) {
    const turn = new TurnWatch()
    // The summary of the turn that ended last, while it is being made.
    let summary: Promise<void> = Promise.resolve()
    return (event: ThreadEvent) => {
      const ended = turn.take(event)
      if (ended && key) this.hooks.turnEnded(tab.id, key, ended.outcome)
      if (ended) this.hooks.stale(tab.project, "space")
      if (!current()) {
        // A parked session's turn ended while its thread was away. Nothing shows it, so it closes. Its transcript keeps the turn.
        if (ended) away()
        return
      }
      if (event.kind === "context") this.store.updateThread(tab.id, { context: event.reading })
      this.hooks.broadcast({ type: "session.event", tabId: tab.id, event })
      if (event.kind === "item" && event.item.type === "result" && turn.message) summary = this.turns.end(tab.id, turn.message, current)
      if (!ended) return
      // A stop or a failure holds the queue at once. A Force stop closes the session right after, before the summary below is made.
      if (ended.held) this.queue.hold(tab.id)
      const message = turn.message
      // The next queued turn starts from the checkpoint this one ends on, so it waits for it.
      void summary.then(async () => {
        if (!current()) return
        await this.moveThread(tab.id, message, current)
        if (!ended.held) this.sendNextQueued(tab.id)
      })
    }
  }

  /** Comet's own tools for a session, besides handing work to another agent. */
  private tools(tab: TabInfo, agent: Agent, key: string | undefined, current: () => boolean): ToolGroup[] {
    // A parked thread is off its tab, so what its agent opens would show beside another thread.
    const shown = (message: CoreMessage) => {
      if (!current()) throw new Error("This thread is no longer on show in its tab, so Comet cannot open anything beside it.")
      this.hooks.broadcast(message)
    }
    return [
      ...(movable(agent, key) ? [moveTools((dir) => this.askMove(tab.id, dir))] : []),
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
const movable = (agent: Agent, key: string | undefined) => !!agent.movesThreads && !key

const end = ({ session, handoffs, tools }: Live) => {
  session.close()
  handoffs.close()
  tools.close()
}
