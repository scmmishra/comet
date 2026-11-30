import type { TurnOutcome } from "@comet/plugin"
import { followUpFor, REVIEW_SCOPES, type AgentId, type ChangedFile, type CoreMessage, type FileChange, type FollowUp, type ImageAttachment, type PermissionAnswer, type PluginLayout, type ProjectPart, type QueuedMessage, type ReviewScope, type RunSettings, type TabInfo, type ThreadEvent, type ThreadItem, type ThreadSummary } from "@comet/protocol"
import { requireFeature, type Agent, type AgentSession } from "./agents/agent"
import type { Agents } from "./agents/registry"
import { resultMessage } from "./agents/turn-items"
import type { Delegations, Handoffs } from "./delegate/delegations"
import type { KeyedThread } from "./plugins/plugins"
import { branchBase, capture, captureWithin, changesSince, checkpointChanges, headTree, releaseCheckpoints } from "./checkpoints"
import { errorMessage } from "./errors"
import { git } from "./git"
import type { Handlers, Send } from "./handlers"
import { checkImages } from "./images"
import { isProjectFolder, notAFolder } from "./project-path"
import { currentBranch } from "./space"
import { Terminals } from "./terminals"
import { moveTools } from "./tools/move"
import type { SessionTools, ToolSessions } from "./tools/sessions"
import type { ToolGroup } from "./tools/tool"
import { viewPaneTools } from "./tools/view-pane"
import { TurnWatch } from "./turn"
import { SHOW_TOOLS } from "./visuals/show"
import { checkpointsOf, keyedId, keyedProject, loadWindowState, paneWidths, saveWindowState, type ClosedTab, type TabThread, type WindowState } from "./window-state"
import { checkoutRoot, createWorktree, listWorktrees, mainCheckout, matchingFolder, removeWorktree, samePath } from "./worktrees"

type WindowMessage =
  | "tabs.save"
  | "tab.move"
  | "widths.save"
  | "tab.reopen"
  | "session.send"
  | "queue.send"
  | "queue.remove"
  | "queue.resume"
  | "thread.clear"
  | "thread.rename"
  | "thread.fork"
  | "thread.rewind"
  | "thread.delete"
  | "session.interrupt"
  | "session.forceStop"
  | "branch.restore"
  | "worktree.remove"
  | "tasks.stop"
  | "permission.answer"
  | "question.answer"
  | "thread.resume"
  | "review.get"
  | "terminal.open"
  | "terminal.input"
  | "terminal.resize"

/** Enough recent folders to pick from. */
const MAX_RECENT = 20
/** How many closed tabs ⌘⇧T can bring back. */
const CLOSED_TABS = 10
/** How long a thread's first prompt waits for the checkpoint its turns are measured from. */
const BASELINE_WAIT_MS = 5_000

/** Thrown by `send` when a plugin moved the tab to another thread before the message went out. */
class ThreadMoved extends Error {
  constructor() {
    super("The tab moved to another thread before the message was sent.")
  }
}

/** A session that runs a thread, with the work its agent hands to others and Comet's tools for it. */
interface Live {
  readonly session: AgentSession
  readonly handoffs: Handoffs
  readonly tools: SessionTools
}

interface WindowHooks {
  /** Sends to every client. */
  readonly broadcast: Send
  /** The agents that run the tabs' threads. */
  readonly agents: Pick<Agents, "get" | "all">
  /** Lets each session hand work to another agent. */
  readonly delegations: Pick<Delegations, "open">
  /** Gives each session Comet's tools over MCP. */
  readonly tools: Pick<ToolSessions, "open">
  /** A tab closed, so what runs for it can stop. */
  readonly tabClosed: (tabId: string) => void
  /** The tabs, the one in front or a tab's folder changed, so what is on screen may have. */
  readonly tabsChanged: () => void
  /** What was read about a project has changed, such as its branch and counts as a turn ends, so every client needs it again. */
  readonly stale: (project: string, part: ProjectPart) => void
  /** A turn ended in a plugin's thread, named by its full key, even while the thread was away from its tab. */
  readonly turnEnded: (tabId: string, threadKey: string, outcome: TurnOutcome) => void
  /** A tab moved to another thread. `threadKey` is the full key of a plugin's thread, or undefined for the tab's own. */
  readonly threadShown: (tabId: string, threadKey: string | undefined) => void
}

/**
 * The window's tabs and what runs for them: each tab's agent session and its panel terminals. The
 * app owns the tabs and sends them on every change. The core keeps each tab's thread: its session,
 * its checkpoints for Review and its last context reading. It also keeps each tab's plugin layout.
 */
export class Window {
  private state: WindowState = loadWindowState()
  /** Each tab's session, once its thread has run a turn in this run of Comet. */
  private sessions = new Map<string, Live>()
  /**
   * Sessions whose turn still runs in a thread a plugin switched the tab away from, by keyed id.
   * One rejoins its tab when the thread comes back, and closes once its turn ends while away.
   */
  private readonly parked = new Map<string, { readonly tabId: string; readonly live: Live }>()
  private terminals: Terminals
  /** Each tab's last turn being ended. Review waits for it, so it reads the checkpoint the turn ends on. */
  private readonly turnEnds = new Map<string, Promise<void>>()
  /** Where each tab's thread moves when its running turn ends, as its agent asked: another checkout of its repo. */
  private readonly moves = new Map<string, string>()

  /** The messages about the window's tabs, their threads and their terminals. */
  readonly handlers: Handlers<WindowMessage> = {
    "tabs.save": (message, reply) => this.save(message.tabs, message.active, reply),
    "tab.move": (message) => this.moveTab(message.tabId, message.project),
    "widths.save": (message) => this.saveWidths(message.widths),
    "tab.reopen": (_, reply) => this.reopenTab(reply),
    "session.send": (message, reply) => {
      if (message.newWorktree) return this.sendInWorktree(message.tabId, message.text, checkImages(message.images ?? []), reply)
      return this.send(message.tabId, message.text, checkImages(message.images ?? []), message.followUp)
    },
    "queue.send": (message) => this.sendQueued(message.tabId, message.id),
    "queue.remove": (message) => this.removeQueued(message.tabId, message.id),
    "queue.resume": (message) => this.resumeQueue(message.tabId),
    "thread.clear": (message) => this.clearThread(message.tabId),
    "thread.rename": (message) => this.renameThread(message.tabId, message.title),
    "thread.fork": (message, reply) => this.forkThread(message.tabId, reply, message.messageId),
    "thread.rewind": (message) => this.rewindThread(message.tabId, message.messageId, message.restoreFiles),
    "thread.delete": (message) => this.deleteThread(message.tabId),
    "session.interrupt": (message) => this.interrupt(message.tabId),
    "session.forceStop": (message) => this.forceStop(message.tabId),
    "branch.restore": (message) => this.restoreBranch(message.tabId),
    "worktree.remove": async (message, reply) => {
      await this.removeWorktree(message.tabId)
      return reply({ type: "worktree.removed", tabId: message.tabId })
    },
    "tasks.stop": (message) => this.stopTasks(message.tabId, message.ids),
    "permission.answer": (message) => this.answerPermission(message.tabId, message.requestId, message.answer),
    "question.answer": (message) => this.answerQuestion(message.tabId, message.requestId, message.answers),
    "thread.resume": (message, reply) => this.resume(message.tabId, message.agent, message.threadId, reply),
    "review.get": async (message, reply) => {
      if (!REVIEW_SCOPES.includes(message.scope)) throw new Error(`Review has no scope called “${message.scope}”.`)
      return reply({ type: "review", tabId: message.tabId, scope: message.scope, files: await this.review(message.tabId, message.scope) })
    },
    "terminal.open": (message) => this.openTerminal(message.id, message.cols, message.rows),
    "terminal.input": (message) => this.terminalInput(message.id, message.data),
    "terminal.resize": (message) => this.resizeTerminal(message.id, message.cols, message.rows),
  }

  constructor(private readonly hooks: WindowHooks) {
    this.terminals = new Terminals({
      output: (id, data) => hooks.broadcast({ type: "terminal.output", id, data }),
      exit: (id, code) => hooks.broadcast({ type: "terminal.exit", id, code }),
    })
    void this.releaseCheckpoints()
  }

  /**
   * Lets Git prune the checkpoints no saved thread names any more, such as those of a cleared thread. It
   * runs once at start, so it never races a checkpoint being taken.
   */
  private releaseCheckpoints() {
    const threads = [
      ...this.state.tabs.map((tab) => ({ project: tab.project, thread: this.state.threads[tab.id] })),
      ...this.state.closed.map((closed) => ({ project: closed.tab.project, thread: closed.thread })),
      ...Object.entries(this.state.keyed).map(([id, thread]) => ({ project: keyedProject(id), thread })),
    ]
    return releaseCheckpoints(threads.map(({ project, thread }) => ({ project, commits: thread ? checkpointsOf(thread) : [] })))
  }

  /** Sends a client the window: its pane widths, its recent folders and tabs, then each tab's session, then each tab's thread. */
  async greet(reply: Send) {
    reply({ type: "widths", widths: this.state.widths })
    this.sendTabs(reply)
    // Every tab's session goes before the first transcript is read, so no started tab shows the start screen meanwhile.
    const tabs = this.state.tabs
    for (const tab of tabs) this.sendSession(tab, reply)
    for (const tab of tabs) await this.sendHistory(tab, reply)
  }

  /**
   * Sends a client the tabs as they are saved, after the recent folders. With no tab saved it opens one in a
   * recent folder, so it needs the folders that are still there.
   */
  sendTabs(reply: Send) {
    reply({ type: "recent", projects: this.recent() })
    reply({ type: "tabs", tabs: this.state.tabs, active: this.state.active })
  }

  /**
   * Offers the app the tab closed last whose folder is still there, as ⌘⇧T asks. Its terminals ended when it
   * closed, so it comes back without them. The app adds it and saves, and the save gives it its thread back.
   */
  reopenTab(reply: Send) {
    const closed = this.state.closed.filter(({ tab }) => isProjectFolder(tab.project))
    this.persist({ closed })
    const found = closed.at(-1)
    if (!found) return
    const { tab, index } = found
    reply({ type: "tab.reopened", tab: { ...tab, terminals: [], ...(tab.terminals.some((terminal) => terminal.id === tab.panelActive) ? { panelActive: undefined } : {}) }, index })
  }

  /** Sends a client a tab's queue, its thread's branch and the session the thread runs in. */
  private sendSession(tab: TabInfo, reply: Send) {
    const thread = this.thread(tab.id)
    if (thread.queue?.length) reply({ type: "queue", tabId: tab.id, messages: thread.queue, held: !!thread.queueHeld })
    if (thread.branch) reply({ type: "thread.branch", tabId: tab.id, branch: thread.branch })
    if (thread.sessionId) reply(sessionMessage(tab.id, thread))
  }

  /** Sends a client a tab's thread, read back from its agent's transcript. A thread that has not started has none. */
  private async sendHistory(tab: TabInfo, reply: Send) {
    const { sessionId } = this.thread(tab.id)
    if (!sessionId) return
    const items = await this.history(tab, sessionId)
    reply(this.historyMessage(tab.id, items))
    if (!this.thread(tab.id).context) this.fillContext(tab.id, sessionId)
  }

  /** Saves the pane widths the app sends, keeping only the ones that are a width. */
  saveWidths(widths: unknown) {
    this.persist({ widths: paneWidths(widths) })
  }

  /**
   * Takes the app's tabs. A tab it knows stays in the folder it is in. A new tab whose folder is not there
   * is left out, and the app hears of it and goes back to the tabs that were saved. A tab that opened a
   * folder makes it the most recent. A tab that changed its agent starts its session there. A tab that
   * closed ends its session and its shells. A tab that was closed and is listed again takes its thread and
   * layout back. A thread keeps the agent it started on, whatever its tab says later.
   */
  save(listed: readonly TabInfo[], active: string | undefined, reply: Send) {
    const before = new Map(this.state.tabs.map((tab) => [tab.id, tab]))
    const refused = listed.filter((tab) => !before.has(tab.id) && !isProjectFolder(tab.project))
    const tabs = listed.filter((tab) => !refused.includes(tab)).map((tab) => ({ ...tab, project: before.get(tab.id)?.project ?? tab.project }))
    const opened = tabs.filter((tab) => !before.has(tab.id)).map((tab) => tab.project)
    const back = this.state.closed.filter(({ tab }) => !before.has(tab.id) && tabs.some((found) => found.id === tab.id))
    const kept = <T>(byTab: Readonly<Record<string, T>>) => Object.fromEntries(tabs.flatMap((tab) => (byTab[tab.id] ? [[tab.id, byTab[tab.id]!]] : [])))
    // A closed tab is kept a while, with its thread and layout, so ⌘⇧T can bring it back.
    const closing = this.state.tabs.flatMap((tab, index): ClosedTab[] =>
      tabs.some((found) => found.id === tab.id) ? [] : [{ tab, index, ...(this.state.threads[tab.id] ? { thread: this.state.threads[tab.id] } : {}), ...(this.state.layouts[tab.id] ? { layout: this.state.layouts[tab.id] } : {}) }],
    )
    const closed = [...this.state.closed.filter((found) => !back.includes(found)), ...closing].slice(-CLOSED_TABS)
    // A plugin thread outlives its tab under its key, so opening the key again resumes it. A tab that comes back shows it again.
    const keyed = { ...this.state.keyed }
    for (const { tab, thread } of closing) if (thread?.key) keyed[keyedId(tab.project, thread.key)] = thread
    for (const { tab, thread } of back) if (thread?.key) delete keyed[keyedId(tab.project, thread.key)]
    const of = <K extends "thread" | "layout">(part: K) => Object.fromEntries(back.flatMap((found) => (found[part] ? [[found.tab.id, found[part]]] : []))) as Record<string, NonNullable<ClosedTab[K]>>
    const shown = refused.some((tab) => tab.id === active) ? this.state.active : active
    this.persist({ tabs, active: shown, threads: { ...kept(this.state.threads), ...of("thread") }, layouts: { ...kept(this.state.layouts), ...of("layout") }, closed, keyed })
    for (const tab of tabs) {
      const old = before.get(tab.id)
      if (old && old.agent !== tab.agent) this.closeSession(tab.id)
      else if (old && !sameRunSettings(old, tab))
        this.sessions
          .get(tab.id)
          ?.session.configure(tab)
          .catch((error) => this.hooks.broadcast({ type: "error", message: "Comet could not change how the thread runs", detail: errorMessage(error) }))
    }
    for (const id of before.keys()) {
      if (tabs.some((tab) => tab.id === id)) continue
      this.closeSession(id)
      this.turnEnds.delete(id)
      this.hooks.tabClosed(id)
    }
    if (opened.length) this.remember(opened)
    this.terminals.retain(new Set(tabs.flatMap((tab) => tab.terminals.map((terminal) => terminal.id))))
    for (const { tab } of back) {
      this.sendSession(tab, reply)
      void this.sendHistory(tab, reply)
    }
    this.hooks.tabsChanged()
    if (!refused.length) return
    this.sendTabs(reply)
    throw notAFolder(refused[0]!.project)
  }

  /** Moves a tab whose thread has not started into another folder. A thread's transcript, baseline and Review belong to its folder. */
  moveTab(tabId: string, project: string) {
    this.requireUnstarted(tabId)
    this.putTab(tabId, project)
  }

  private requireUnstarted(tabId: string) {
    if (this.thread(tabId).sessionId) throw new Error("A tab can change its project only before its thread starts.")
  }

  /** Puts a tab in a folder and tells the app. Its session closes, so its next message runs there. */
  private putTab(tabId: string, project: string) {
    this.closeSession(tabId)
    this.persist({ tabs: this.state.tabs.map((tab) => (tab.id === tabId ? { ...tab, project } : tab)) })
    this.remember([project])
    this.hooks.broadcast({ type: "tab.moved", tabId, project })
    this.hooks.tabsChanged()
  }

  /** Sends a thread's first message from a new worktree, named from it. A worktree that cannot be made gives the message back. */
  async sendInWorktree(tabId: string, text: string, images: readonly ImageAttachment[], reply: Send) {
    try {
      this.requireUnstarted(tabId)
      this.moveTab(tabId, await createWorktree(this.tab(tabId).project, text))
    } catch (error) {
      reply({ type: "session.unsent", tabId, text, images })
      throw error
    }
    await this.send(tabId, text, images)
  }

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
      return this.setQueue(tabId, [...(this.thread(tabId).queue ?? []), { id: crypto.randomUUID(), text, ...(images.length ? { images } : {}) }])
    }
    const tab = this.tab(tabId)
    if (!this.thread(tabId).threadStart) {
      const key = this.thread(tabId).key
      // The first turn of a thread without one lists no changes, and the turns after it are measured from where it ended.
      const threadStart = await captureWithin(tab.project, BASELINE_WAIT_MS)
      if (this.thread(tabId).key !== key) throw new ThreadMoved()
      if (threadStart) this.updateThread(tabId, { threadStart })
    }
    this.live(tab).session.send(text, images)
    void this.recordBranch(tabId)
  }

  /** Continues a past thread in a tab, on the agent it ran on. The tab may hold a session that never sent a message; the thread replaces it. */
  async resume(tabId: string, agent: AgentId, threadId: string, reply: Send) {
    const tab = this.tab(tabId)
    // An agent Comet does not run is refused before the tab's own session closes.
    this.hooks.agents.get(agent)
    this.closeSession(tabId)
    this.setThread(tabId, { sessionId: threadId, agent })
    reply(this.historyMessage(tabId, await this.history(tab, threadId)))
    this.fillContext(tabId, threadId)
  }

  /**
   * Shows the thread for `key` in a tab, as a plugin asked. A key that led to a thread before resumes
   * it. A new one starts empty and, given a prompt, sends it.
   */
  async openKey(tabId: string, thread: KeyedThread) {
    const leaving = this.thread(tabId)
    if (leaving.key === thread.key) return
    const tab = this.tab(tabId)
    this.parkSession(tabId)
    // The thread leaving keeps everything under its key, and the one coming takes back what it kept.
    const id = keyedId(tab.project, thread.key)
    const coming = this.state.keyed[id] ?? this.shownKeyThread(tab.project, thread.key) ?? { key: thread.key }
    const { [id]: _taken, ...keyed } = this.state.keyed
    this.persist({ keyed: leaving.key ? { ...keyed, [keyedId(tab.project, leaving.key)]: leaving } : keyed })
    this.setThread(tabId, coming)
    const sessionId = coming.sessionId
    if (thread.title) this.hooks.broadcast({ type: "tab.title", tabId, title: thread.title })
    const items = sessionId ? await this.history(tab, sessionId) : []
    // Another key may have taken the tab while the transcript was read.
    if (this.thread(tabId).key !== thread.key) return
    // A thread whose turn kept running while away rejoins the tab, and its turn shows from where it is.
    const back = this.parked.get(id)
    if (back?.tabId === tabId) {
      this.parked.delete(id)
      // A message sent while the transcript was read opened a session of its own. The one that kept running takes its place.
      this.closeSession(tabId)
      this.sessions.set(tabId, back.live)
    }
    // A transcript read mid-turn closes that turn with a result timed to its last reply. The turn is still running, so its result is left for the live one.
    const running = back?.live.session.busy ?? false
    const shown = running && items.at(-1)?.type === "result" ? items.slice(0, -1) : items
    this.hooks.broadcast(this.historyMessage(tabId, shown))
    if (running) this.hooks.broadcast({ type: "session.event", tabId, event: { kind: "status", busy: true } })
    // A task's request that came while the thread was away still waits for the user.
    for (const item of back?.live.handoffs.pending() ?? []) this.hooks.broadcast({ type: "session.event", tabId, event: { kind: "item", item } })
    if (sessionId) this.fillContext(tabId, sessionId)
    // A queue whose turn ended while the thread was away sends its next message now.
    if (!running) this.sendNextQueued(tabId)
    // A new thread starts with the plugin's prompt. A newer key that took the tab during the send has its
    // own prompt, so this one goes unsaid.
    if (!sessionId && thread.prompt) await this.send(tabId, thread.prompt).catch((error) => { if (!(error instanceof ThreadMoved)) throw error })
  }

  /** Sends a queued message now: into the running turn, or as a turn of its own. */
  async sendQueued(tabId: string, id: string) {
    const queued = this.thread(tabId).queue?.find((message) => message.id === id)
    if (!queued) return
    const running = this.sessions.get(tabId)?.session
    // An agent that cannot take a message mid-turn keeps it queued until the turn ends.
    if (running?.busy && !this.steers(tabId)) return
    this.removeQueued(tabId, id)
    // Send now is asked for outright, so even a slash command goes into the running turn.
    if (running?.busy) return running.steer!(queued.text, queued.images)
    await this.send(tabId, queued.text, queued.images)
  }

  removeQueued(tabId: string, id: string) {
    this.setQueue(tabId, (this.thread(tabId).queue ?? []).filter((message) => message.id !== id))
  }

  /** Sends the queue again after a stop or an error paused it. */
  resumeQueue(tabId: string) {
    this.setQueue(tabId, this.thread(tabId).queue ?? [], false)
    this.sendNextQueued(tabId)
  }

  /** Starts the next queued message as its own turn, unless a turn runs or the queue is paused. */
  private sendNextQueued(tabId: string) {
    const thread = this.thread(tabId)
    const [next, ...rest] = thread.queue ?? []
    if (!next || thread.queueHeld || this.sessions.get(tabId)?.session.busy) return
    this.setQueue(tabId, rest)
    this.send(tabId, next.text, next.images).catch((error) => this.hooks.broadcast({ type: "error", message: "Comet could not send a queued message", detail: errorMessage(error) }))
  }

  private setQueue(tabId: string, queue: readonly QueuedMessage[], held = this.thread(tabId).queueHeld ?? false) {
    this.updateThread(tabId, { queue, queueHeld: held && queue.length > 0 })
  }

  /** Asks a tab's turn to stop, and with it the work its agent handed to others. */
  interrupt(tabId: string) {
    const live = this.sessions.get(tabId)
    live?.handoffs.stop()
    return live?.session.interrupt()
  }

  stopTasks(tabId: string, ids: readonly string[]) {
    return this.sessions.get(tabId)?.session.stopTasks?.(ids)
  }

  /** Notes the branch the tab's thread runs on now. A detached HEAD keeps the branch it last ran on. */
  private async recordBranch(tabId: string) {
    const tab = this.state.tabs.find((found) => found.id === tabId)
    const branch = tab && (await currentBranch(tab.project))
    if (branch && branch !== this.thread(tabId).branch) this.updateThread(tabId, { branch })
  }

  /** The thread for a key that another tab shows, so a second tab opening the key resumes the same session. */
  private shownKeyThread(project: string, key: string): TabThread | undefined {
    const tab = this.state.tabs.find((found) => found.project === project && this.state.threads[found.id]?.key === key)
    const shown = tab && this.state.threads[tab.id]!
    return shown?.sessionId ? { key, sessionId: shown.sessionId, agent: shown.agent } : undefined
  }

  /**
   * Switches the tab's project back to the branch its thread last ran on, after T3 Code. Git refuses
   * when uncommitted changes would be lost, and the user sees why.
   */
  async restoreBranch(tabId: string) {
    const { project } = this.tab(tabId)
    const branch = this.thread(tabId).branch
    try {
      if (!branch) throw new Error("This thread has no branch to go back to.")
      await git(project, ["switch", branch])
    } finally {
      this.hooks.stale(project, "space")
    }
  }

  /** Ends a turn that did not stop when asked. Its session closes, and the next message starts a new one on the thread. */
  forceStop(tabId: string) {
    if (this.sessions.get(tabId)?.session.forceStop()) this.closeSession(tabId)
  }

  /** Answers a request in a tab's thread. A request of work handed to another agent goes to that agent. */
  answerPermission(tabId: string, requestId: string, answer: PermissionAnswer) {
    const live = this.sessions.get(tabId)
    if (live && !live.handoffs.answerPermission(requestId, answer)) live.session.answerPermission(requestId, answer)
  }

  answerQuestion(tabId: string, requestId: string, answers: Readonly<Record<string, string>> | undefined) {
    const live = this.sessions.get(tabId)
    if (live && !live.handoffs.answerQuestion(requestId, answers)) live.session.answerQuestion(requestId, answers)
  }

  /**
   * Moves a tab's session aside when a plugin switches the tab to another thread. A turn still running goes
   * on, out of sight, so switching conversations never stops the agent. An idle session closes.
   */
  private parkSession(tabId: string) {
    const live = this.sessions.get(tabId)
    const key = this.thread(tabId).key
    if (!live) return
    this.sessions.delete(tabId)
    if (live.session.busy && key) this.parked.set(keyedId(this.tab(tabId).project, key), { tabId, live })
    else close(live)
  }

  /** Closes a tab's session. A move it asked for goes with it, since the move waits for its turn to end. */
  private closeSession(tabId: string) {
    const live = this.sessions.get(tabId)
    if (live) close(live)
    this.sessions.delete(tabId)
    this.moves.delete(tabId)
  }

  /** Starts a fresh session in a tab, as /clear asks. The tab keeps its plugin key and its queue, and its thread starts empty. */
  clearThread(tabId: string) {
    this.closeSession(tabId)
    this.setThread(tabId, startedOver(this.thread(tabId)))
    this.hooks.broadcast({ type: "session.history", tabId, items: [] })
  }

  /** Names a tab and its session. The agent keeps the name with the thread, so the thread list shows it. */
  async renameThread(tabId: string, title: string) {
    const name = title.trim()
    if (!name) throw new Error("A thread needs a name.")
    const { agent, project, sessionId } = this.started(tabId)
    requireFeature(agent, "rename", "rename a thread")
    await agent.threads.rename!(project, sessionId, name)
    this.hooks.broadcast({ type: "tab.title", tabId, title: name })
  }

  /**
   * Copies a tab's session into a new one, under the tab's name, for the app to open beside it. Given
   * one of the user's messages, the copy ends with that message's turn.
   */
  async forkThread(tabId: string, reply: Send, messageId?: string) {
    const { agent, project, sessionId } = this.started(tabId)
    requireFeature(agent, "fork", "fork a thread")
    const title = `${this.tab(tabId).title} (fork)`
    const threadId = await agent.threads.fork!(project, sessionId, { title, ...(messageId ? { messageId } : {}) })
    this.threadsStale(project)
    reply({ type: "thread.forked", tabId, agent: agent.id, threadId, title })
  }

  /**
   * Takes a tab's thread back to before one of the user's messages, so the user can send it again,
   * changed. The agent forgets that message and what followed. With `restoreFiles`, the files the agent's
   * tools changed since go back as they were. An agent whose transcript keeps the old messages until the
   * next turn runs names where the thread resumes, and the thread hides them until then.
   */
  async rewindThread(tabId: string, messageId: string, restoreFiles: boolean) {
    const tab = this.tab(tabId)
    const { agent, sessionId } = this.started(tabId)
    requireFeature(agent, "rewind", "rewind a thread")
    if (restoreFiles) requireFeature(agent, "restore-files", "restore the files a thread changed")
    if (this.sessions.get(tabId)?.session.busy) throw new Error(`Stop ${agent.name} before you rewind the thread.`)
    await this.requireAfterMove(tab, sessionId, messageId)
    // The files go back first, while the transcript still holds the messages that changed them.
    if (restoreFiles) await this.live(tab).session.restoreFiles!(messageId)
    this.closeSession(tabId)
    const rewound = await agent.threads.rewind!(tab.project, sessionId, messageId)
    // The last turn's checkpoints describe work the rewind took back. The next turn starts from the files as they are now.
    const turnTo = await capture(tab.project).catch(() => undefined)
    const { threadStart } = this.thread(tabId)
    const kept = { ...startedOver(this.thread(tabId)), ...(threadStart ? { threadStart } : {}), ...(turnTo ? { turnTo } : {}) }
    // A rewind to the first message leaves nothing to resume, so the next message starts a new session.
    const rewind = !rewound.empty && rewound.resumeAt ? { at: rewound.resumeAt, from: messageId } : undefined
    this.setThread(tabId, rewound.empty ? kept : { ...this.thread(tabId), ...kept, turnFrom: undefined, rewind })
    this.hooks.broadcast(this.historyMessage(tabId, rewound.empty ? [] : await this.history(tab, sessionId)))
  }

  /** Refuses a rewind to the message whose turn moved the thread into its folder, or to one before it. Those turns ran in another folder. */
  private async requireAfterMove(tab: TabInfo, sessionId: string, messageId: string) {
    const { movedAt } = this.thread(tab.id)
    if (!movedAt) return
    const ids = (await this.agent(tab).threads.history(tab.project, sessionId)).map((item) => item.id)
    const [to, moved] = [ids.indexOf(messageId), ids.indexOf(movedAt)]
    if (moved >= 0 && to <= moved) throw new Error("The thread moved into this worktree after that message, so it can rewind only to a message sent here.")
  }

  /**
   * Notes that a tab's thread moves into another checkout of its repo, `dir`, once its turn ends. A move
   * back to the tab's own folder cancels one. Returns the folder in that checkout that matches the tab's.
   */
  private askMove(tabId: string, dir: string): string {
    const { project } = this.tab(tabId)
    const to = isProjectFolder(dir) ? matchingFolder(project, dir) : undefined
    if (!to) throw new Error(`${dir} is not a checkout of this project's repo.`)
    if (samePath(to, project)) this.moves.delete(tabId)
    else this.moves.set(tabId, to)
    return to
  }

  /**
   * Moves a tab's thread into the folder its agent asked for, after its turn. Review starts again from the
   * files there, and the thread records the branch there. The next turn resumes the thread in the new folder.
   */
  private async moveThread(tabId: string, message: string | undefined) {
    const to = this.moves.get(tabId)
    this.moves.delete(tabId)
    const { sessionId } = this.thread(tabId)
    if (!to || !sessionId) return
    if (!isProjectFolder(to)) {
      this.hooks.broadcast({ type: "error", message: "Comet could not move the thread into the worktree", detail: `${to} is gone.` })
      return
    }
    const agent = this.agent(this.tab(tabId))
    const [threadStart, branch] = await Promise.all([capture(to).catch(() => undefined), currentBranch(to).catch(() => undefined)])
    // The tab may have closed while Git ran.
    if (!this.state.tabs.some((tab) => tab.id === tabId)) return
    this.persist({ moved: { ...this.state.moved, [threadRef(agent.id, sessionId)]: to } })
    const { turnFrom: _from, turnTo: _to, threadStart: _start, branch: _branch, ...kept } = this.thread(tabId)
    this.setThread(tabId, { ...kept, ...(threadStart ? { threadStart, turnTo: threadStart } : {}), ...(branch ? { branch } : {}), ...(message ? { movedAt: message } : {}) })
    this.putTab(tabId, to)
  }

  /**
   * Removes the worktree a tab works in, once no other tab works there. The tab's session closes first, so
   * its agent stops writing there. The app closes the tab after.
   */
  async removeWorktree(tabId: string) {
    const { project } = this.tab(tabId)
    const root = checkoutRoot(project)
    if (!root || mainCheckout(project) === project) throw new Error("This tab works in the repo's main checkout, not in a worktree.")
    if (this.state.tabs.some((tab) => tab.id !== tabId && checkoutRoot(tab.project) === root)) throw new Error("Close the other tabs in this worktree first.")
    this.closeSession(tabId)
    await removeWorktree(project)
  }

  /**
   * Deletes a tab's session from this Mac and starts the tab afresh. The session closes first, so
   * the agent stops writing to the transcript before it goes. Review's checkpoints go with the thread.
   */
  async deleteThread(tabId: string) {
    const { agent, project, sessionId } = this.started(tabId)
    requireFeature(agent, "delete", "delete a thread")
    this.clearThread(tabId)
    await agent.threads.delete!(project, sessionId)
    this.threadsStale(project)
  }

  /** A repo's threads changed. Its main checkout and each folder a tab works in list them. */
  private threadsStale(project: string) {
    const main = mainCheckout(project)
    const folders = this.state.tabs.map((tab) => tab.project).filter((dir) => mainCheckout(dir) === main)
    for (const dir of new Set([main, ...folders])) this.hooks.stale(dir, "threads")
  }

  /** A tab's agent, its project and its session, which must have started. */
  private started(tabId: string) {
    const { sessionId } = this.thread(tabId)
    if (!sessionId) throw new Error("The thread has not started yet.")
    const tab = this.tab(tabId)
    return { agent: this.agent(tab), project: tab.project, sessionId }
  }

  /** Whether a tab's agent takes a message into a running turn. */
  private steers(tabId: string) {
    return this.agent(this.tab(tabId)).features.includes("steer")
  }

  /** The agent that runs a tab's thread: the one the thread started on, else the one the tab names. */
  private agent(tab: TabInfo): Agent {
    return this.hooks.agents.get(this.thread(tab.id).agent ?? tab.agent)
  }

  /**
   * What changed in a tab's project in the span `scope` names. The thread and last-turn scopes compare
   * checkpoints, after T3 Code, so they show finished turns. A thread with no finished turn has none, and
   * neither has a folder that is not a Git repo. A Git failure, such as a diff too large to read, reaches
   * the user, so it never reads as no changes.
   */
  async review(tabId: string, scope: ReviewScope): Promise<FileChange[]> {
    const project = this.tab(tabId).project
    const read = (changes: Promise<FileChange[]>) =>
      changes.catch((error) => {
        throw new Error(`Review could not read the changes. ${errorMessage(error)}`)
      })
    if (scope === "thread" || scope === "turn") {
      await this.turnEnds.get(tabId)
      const thread = this.thread(tabId)
      const from = scope === "thread" ? thread.threadStart : thread.turnFrom
      return from && thread.turnTo ? read(checkpointChanges(project, from, thread.turnTo)) : []
    }
    return read(changesSince(project, scope === "git" ? headTree : branchBase))
  }

  /**
   * The recent threads of a project and of the matching folders in its repo's other checkouts, across every
   * agent, newest first. Each names the folder it runs in.
   */
  async recentThreads(project: string): Promise<ThreadSummary[]> {
    const folders = (await listWorktrees(project)).map((worktree) => worktree.path)
    if (!folders.length) folders.push(project)
    const ours = (dir: string | undefined) => (dir ? folders.find((folder) => samePath(folder, dir)) : undefined)
    const found = new Map<string, ThreadSummary>()
    for (const agent of this.hooks.agents.all()) {
      const lists = await Promise.all(folders.map(async (folder) => ({ folder, threads: await agent.threads.list(folder).catch(() => []) })))
      for (const { folder, threads } of lists) {
        for (const { dir, ...thread } of threads) {
          const ref = threadRef(agent.id, thread.id)
          if (found.has(ref)) continue
          // A thread runs where it last moved, else where its agent says it started, else where it was listed.
          const moved = this.state.moved[ref]
          found.set(ref, { ...thread, agent: agent.id, project: (moved && isProjectFolder(moved) ? moved : undefined) ?? ours(dir) ?? folder })
        }
      }
    }
    return [...found.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** Starts a terminal in the project of the tab that lists it, or reattaches to it. */
  openTerminal(id: string, cols: number, rows: number) {
    const tab = this.state.tabs.find((found) => found.terminals.some((terminal) => terminal.id === id))
    if (!tab) throw new Error("Comet could not find the tab this terminal belongs to.")
    this.terminals.open(id, tab.project, cols, rows)
  }

  terminalInput(id: string, data: string) {
    this.terminals.input(id, data)
  }

  resizeTerminal(id: string, cols: number, rows: number) {
    this.terminals.resize(id, cols, rows)
  }

  activeTab(): TabInfo | undefined {
    return this.state.tabs.find((tab) => tab.id === this.state.active)
  }

  /** The folder a saved tab works in. */
  projectOf(tabId: string): string {
    return this.tab(tabId).project
  }

  layout(tabId: string): PluginLayout | undefined {
    return this.state.layouts[tabId]
  }

  /** The full key of the plugin thread a tab shows, or undefined while it shows its own thread. */
  threadKeyOf(tabId: string): string | undefined {
    return this.thread(tabId).key
  }

  setLayout(tabId: string, layout: PluginLayout) {
    this.tab(tabId)
    this.persist({ layouts: { ...this.state.layouts, [tabId]: layout } })
  }

  stop() {
    for (const live of [...this.sessions.values(), ...[...this.parked.values()].map((parked) => parked.live)]) close(live)
    this.terminals.closeAll()
  }

  tab(tabId: string): TabInfo {
    const tab = this.state.tabs.find((found) => found.id === tabId)
    if (!tab) throw new Error("Comet could not find the tab.")
    return tab
  }

  /** Folders tabs have opened, most recent first, a worktree's by its main checkout. A folder that no longer exists is left out. */
  private recent() {
    return this.state.recent.filter(isProjectFolder)
  }

  private thread(tabId: string): TabThread {
    return this.state.threads[tabId] ?? {}
  }

  /** A tab's session, opened on the thread's agent when the tab has none. */
  private live(tab: TabInfo): Live {
    const found = this.sessions.get(tab.id)
    if (found) return found
    const key = this.thread(tab.id).key
    // A closed session may still deliver a message. It no longer speaks for the tab, so it is ignored.
    const current = () => this.sessions.get(tab.id) === created
    const turn = new TurnWatch()
    // The summary of the turn that ended last, while it is being made.
    let summary: Promise<void> = Promise.resolve()
    const emit = (event: ThreadEvent) => {
      const ended = turn.take(event)
      if (ended && key) this.hooks.turnEnded(tab.id, key, ended.outcome)
      if (ended) this.hooks.stale(tab.project, "space")
      if (!current()) {
        // A parked session's turn ended while its thread was away. Nothing shows it, so it closes. Its transcript keeps the turn.
        if (ended) this.closeParked(created)
        return
      }
      if (event.kind === "context") this.updateThread(tab.id, { context: event.reading })
      this.hooks.broadcast({ type: "session.event", tabId: tab.id, event })
      if (event.kind === "item" && event.item.type === "result" && turn.message) {
        summary = this.finishTurn(tab.id, turn.message, current)
        this.turnEnds.set(tab.id, summary)
      }
      if (!ended) return
      // A stop or a failure holds the queue at once. A Force stop closes the session right after, before the summary below is made.
      if (ended.held && this.thread(tab.id).queue?.length) this.setQueue(tab.id, this.thread(tab.id).queue!, true)
      const message = turn.message
      // The next queued turn starts from the checkpoint this one ends on, so it waits for it.
      void summary.then(async () => {
        if (!current()) return
        await this.moveThread(tab.id, message)
        if (!ended.held) this.sendNextQueued(tab.id)
      })
    }
    const rewind = this.thread(tab.id).rewind
    const agent = this.agent(tab)
    // A parked thread is off its tab, so what its agent opens would show beside another thread.
    const shown = (message: CoreMessage) => {
      if (!current()) throw new Error("This thread is no longer on show in its tab, so Comet cannot open anything beside it.")
      this.hooks.broadcast(message)
    }
    const handoffs = this.hooks.delegations.open({
      project: tab.project,
      settings: () => this.state.tabs.find((open) => open.id === tab.id) ?? tab,
      // A task's events show only while its session's thread does.
      emit: (event) => current() && this.hooks.broadcast({ type: "session.event", tabId: tab.id, event }),
    })
    const groups: ToolGroup[] = [
      handoffs.tools,
      // A plugin's thread stays in the folder its key belongs to.
      ...(agent.movesThreads && !key ? [moveTools((dir) => this.askMove(tab.id, dir))] : []),
      // A thread that would show the call as a step never hears of the tool, so its agent writes the data out.
      ...(agent.drawsVisuals ? [SHOW_TOOLS] : []),
      viewPaneTools({
        project: () => tab.project,
        changes: (scope) => this.review(tab.id, scope),
        showFile: (path, line) => shown({ type: "file.show", tabId: tab.id, path, ...(line ? { line } : {}) }),
        showReview: (scope, path) => shown({ type: "review.show", tabId: tab.id, scope, ...(path ? { path } : {}) }),
      }),
    ]
    const tools = this.hooks.tools.open(groups)
    const saveSession = (change: Partial<TabThread>) => {
      if (current()) return this.updateThread(tab.id, change)
      // A parked thread keeps its session under its key, so coming back resumes it.
      const id = key && keyedId(tab.project, key)
      const parked = id ? this.state.keyed[id] : undefined
      if (id && parked) this.persist({ keyed: { ...this.state.keyed, [id]: { ...parked, ...change } } })
    }
    const session = agent.open(tab.project, emit, {
      resume: this.thread(tab.id).sessionId,
      ...(rewind ? { resumeAt: rewind.at, onResumedAt: () => current() && this.updateThread(tab.id, { rewind: undefined }) } : {}),
      settings: tab,
      tools: tools.server,
      // The thread belongs to the agent that started it from here on.
      onSessionId: (sessionId) => saveSession({ sessionId, agent: agent.id }),
      // A lost session is dropped with the rewind that waited on it, so neither comes back after a restart. The thread keeps its agent.
      onSessionLost: () => saveSession({ sessionId: undefined, rewind: undefined }),
      // The app names the tab and saves it, as after a rename from Comet. A parked thread's tab shows another thread.
      onRenamed: (title) => current() && this.hooks.broadcast({ type: "tab.title", tabId: tab.id, title }),
      ...(agent.movesThreads && !key ? { onMoved: (dir: string) => void (current() && this.askMove(tab.id, dir)) } : {}),
      // Messages the agent never read go first in the queue, so the user can send them again.
      onUnsent: (messages) => void (current() && this.setQueue(tab.id, [...messages, ...(this.thread(tab.id).queue ?? [])])),
    })
    const created: Live = { session, handoffs, tools }
    this.sessions.set(tab.id, created)
    return created
  }

  private closeParked(live: Live) {
    for (const [id, parked] of this.parked) {
      if (parked.live !== live) continue
      this.parked.delete(id)
      close(live)
    }
  }

  /**
   * Ends a turn, stopped and failed ones too, after T3 Code. It takes the checkpoint the next turn starts
   * from, lists the files the turn changed under its answer and saves the list for when the thread is
   * restored. A turn that a finished background task started runs from the turn before it, like any other.
   * Files a branch switch or a pull brought in are left out. A turn that changed nothing gets no summary.
   */
  private async finishTurn(tabId: string, lastMessage: string, current: () => boolean) {
    const tab = this.state.tabs.find((found) => found.id === tabId)
    if (!tab) return
    // A Git failure leaves the turn with no list of changes, so the user is told why.
    const to = await capture(tab.project).catch((error) => {
      if (current()) this.hooks.broadcast({ type: "error", message: `Comet could not record what the turn in “${tab.title}” changed`, detail: errorMessage(error) })
      return undefined
    })
    if (!to || !current()) return
    const from = this.thread(tabId).turnTo ?? this.thread(tabId).threadStart
    this.updateThread(tabId, { turnTo: to, ...(from ? { turnFrom: from } : { threadStart: to }) })
    await this.recordBranch(tabId)
    if (!from) return
    const files = (await checkpointChanges(tab.project, from, to).catch(() => [])).map(({ patch: _patch, ...file }) => file)
    if (!files.length || !current()) return
    this.updateThread(tabId, { turnChanges: { ...this.thread(tabId).turnChanges, [lastMessage]: files } })
    this.hooks.broadcast({ type: "session.event", tabId, event: { kind: "item", item: changesItem(lastMessage, files) } })
  }

  /** A restored thread, with each turn's saved summary after its result. A thread that cannot be read shows empty, and the user is told. */
  private async history(tab: TabInfo, sessionId: string): Promise<ThreadItem[]> {
    const items = await this.agent(tab).threads.history(tab.project, sessionId).catch((error) => {
      this.hooks.broadcast({ type: "error", message: `Comet could not read the thread in “${tab.title}”`, detail: errorMessage(error) })
      return []
    })
    const { turnChanges: saved = {}, rewind } = this.thread(tab.id)
    const cut = rewind ? items.findIndex((item) => item.id === rewind.from) : -1
    return (cut < 0 ? items : items.slice(0, cut)).flatMap((item) => {
      const files = item.type === "result" ? saved[resultMessage(item.id)] : undefined
      return files ? [item, changesItem(resultMessage(item.id), files)] : [item]
    })
  }

  /**
   * A tab's thread, read back, with the context reading the core holds for it now. The app takes the ring
   * from this message, so a history without the reading would clear it. It is read after the transcript,
   * since a reading may arrive while a long transcript is read.
   */
  private historyMessage(tabId: string, items: readonly ThreadItem[]): CoreMessage {
    const { context } = this.thread(tabId)
    return { type: "session.history", tabId, items, ...(context ? { context } : {}) }
  }

  /** A thread with no context reading gets one now, so its ring shows before its next reply. */
  private fillContext(tabId: string, sessionId: string) {
    const tab = this.state.tabs.find((found) => found.id === tabId)
    if (!tab) return
    void this.agent(tab).threads.context(tab.project, sessionId).catch(() => undefined).then((context) => {
      // The tab may have moved to another thread, or taken a live reading, while the probe ran.
      const thread = this.state.threads[tabId]
      if (!context || thread?.sessionId !== sessionId || thread.context) return
      this.updateThread(tabId, { context })
      this.hooks.broadcast({ type: "session.event", tabId, event: { kind: "context", reading: context } })
    })
  }

  /** Puts folders first among the recent ones. A repo shows there once, by its main checkout, whichever worktree a tab opened. */
  private remember(projects: readonly string[]) {
    this.persist({ recent: [...new Set([...projects.map(mainCheckout), ...this.recent()])].slice(0, MAX_RECENT) })
    this.hooks.broadcast({ type: "recent", projects: this.state.recent })
  }

  private updateThread(tabId: string, change: Partial<TabThread>) {
    this.setThread(tabId, { ...this.thread(tabId), ...change })
  }

  private setThread(tabId: string, thread: TabThread) {
    // The tab's branch notice follows the thread it shows.
    const before = this.state.threads[tabId]
    if (thread.branch !== before?.branch) this.hooks.broadcast({ type: "thread.branch", tabId, ...(thread.branch ? { branch: thread.branch } : {}) })
    // Its queue follows the thread too, so a message queued in one thread never shows in another.
    if (thread.queue !== before?.queue || !!thread.queueHeld !== !!before?.queueHeld) this.hooks.broadcast({ type: "queue", tabId, messages: thread.queue ?? [], held: !!thread.queueHeld })
    this.persist({ threads: { ...this.state.threads, [tabId]: thread } })
    if (thread.key !== before?.key) this.hooks.threadShown(tabId, thread.key)
    if (thread.sessionId !== before?.sessionId || thread.agent !== before?.agent) this.hooks.broadcast(sessionMessage(tabId, thread))
  }

  private persist(change: Partial<WindowState>) {
    this.state = { ...this.state, ...change }
    saveWindowState(this.state)
  }
}

/** Whether two tabs on one agent run the same way, so a save can skip reconfiguring a session. */
const sameRunSettings = (a: RunSettings, b: RunSettings) => a.model === b.model && a.effort === b.effort && !!a.fast === !!b.fast && a.permissionMode === b.permissionMode

const close = ({ session, handoffs, tools }: Live) => {
  session.close()
  handoffs.close()
  tools.close()
}

/** What a thread keeps when it starts over: its plugin key and the messages that wait. */
const startedOver = ({ key, queue, queueHeld }: TabThread): TabThread => ({ ...(key ? { key } : {}), ...(queue ? { queue, queueHeld } : {}) })

/** Tells the app which session a tab's thread runs in, and on which agent. A thread that has not started has neither. */
const sessionMessage = (tabId: string, thread: TabThread): CoreMessage => ({ type: "thread.session", tabId, ...(thread.sessionId ? { sessionId: thread.sessionId, ...(thread.agent ? { agent: thread.agent } : {}) } : {}) })

/** Two agents may give their sessions the same id, so a thread is told apart by both. */
const threadRef = (agent: AgentId, sessionId: string) => `${agent}\n${sessionId}`

const changesItem = (lastMessage: string, files: readonly ChangedFile[]): ThreadItem => ({ type: "changes", id: `changes:${lastMessage}`, files })
