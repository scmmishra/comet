import type { query, CanUseTool, HookCallback, PermissionResult, PermissionUpdate, Query, SDKMessage, SDKRateLimitInfo, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import type { UUID } from "node:crypto"
import { PERMISSION_MODES, type ImageAttachment, type PermissionAnswer, type RunSettings, type ThreadEvent, type ThreadItem } from "@comet/protocol"
import { NULL_PRESENTER, type DriverHost, type DriverSession, type CometToolPresenter, type Emit, type McpEndpoint, type DriverSessionConfig } from "../../engine/driver"
import { RequestBroker, type OpenRequest } from "../../engine/requests"
import { SteerBuffer } from "../../engine/steers"
import { Stop } from "../../engine/stopping"
import { Silence } from "../../engine/silence"
import { errorMessage } from "../../platform/errors"
import { conversationLost, errorItem, forcedStop, resultId, userItem } from "../../engine/turn-items"
import { readContext } from "./context"
import { sdkEffort, sdkModel } from "./models"
import { BackgroundTasks } from "./background-tasks"
import { OwedTurn, REPORT_STATE } from "./owed-turn"
import { claudeCodeFile, claudeCodePath } from "./executable"
import { Subagents } from "./subagents"
import { ASK_USER_QUESTION, keptApprovals, permissionItem, permissionResult, questionItem, questionResult } from "./requests"
import { mcpOptions } from "./probe"
import { claudeSdk } from "./sdk"
import { cometToolPrefix, toolStep } from "./steps"
import { CONVERSATION_NOT_FOUND, signsOut, ThreadMapper } from "./thread"

/** A queue the SDK reads user messages from. A session stays open between turns while it waits. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = []
  private waiting?: (result: IteratorResult<SDKUserMessage>) => void
  private closed = false

  /** `ready` holds every message until it settles, such as until Claude Code has Comet's tools. */
  constructor(private readonly ready: Promise<void> = Promise.resolve()) {}

  push(item: SDKUserMessage) {
    if (this.waiting) {
      this.waiting({ value: item, done: false })
      this.waiting = undefined
    } else this.items.push(item)
  }

  close() {
    this.closed = true
    this.waiting?.({ value: undefined, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () =>
        this.ready.then(() => {
          const item = this.items.shift()
          if (item) return { value: item, done: false }
          if (this.closed) return { value: undefined, done: true }
          return new Promise((resolve) => (this.waiting = resolve))
        }),
    }
  }
}

/** What a Claude session needs beyond any agent's: where its rate-limit updates go, and the idle-compaction setting. */
export interface ClaudeSessionOptions extends DriverSessionConfig, Pick<DriverHost, "compactIdle"> {
  /** Called with each plan rate-limit update Claude sends during a turn. */
  readonly onRateLimit: (info: SDKRateLimitInfo) => void
  /** Called when Claude Code could not authenticate a request, so the account reads as signed out. */
  readonly onSignedOut?: () => void
}

type RequestSuggestions = Parameters<CanUseTool>[2]["suggestions"]
type UserItem = Extract<ThreadItem, { type: "user" }>

const SUBAGENTS_LOST = "Claude Code exited before its subagents finished."
const AUTO_REFUSED = "Claude Code did not start in Auto, so it asks before more of its actions. A setting may turn auto mode off, or the model may have none."
/** Claude Code's tools that move a session into a worktree and back out. */
const WORKTREE_TOOLS = new Set(["EnterWorktree", "ExitWorktree"])
/**
 * How long Claude Code's process stays up with nothing to do, after T3 Code. Each process holds hundreds
 * of megabytes. MCP servers that keep state, such as a browser, start over with a new process, so the
 * wait is long. By then the prompt cache has expired, so resuming costs no extra tokens.
 */
const IDLE_CLOSE_MS = 20 * 60_000
/**
 * How long a request to the API may go without a frame, after T3 Code. Replies stream, so a request answers
 * within seconds. A gateway can hold one open without Claude Code timing out and trying again.
 */
const REQUEST_LIMIT_MS = 10 * 60_000
/** How long a steer waits for Claude Code to move its foreground subagents to the background, after T3 Code. */
const BACKGROUND_MOVE_MS = 5_000
const REQUEST_UNANSWERED = `Claude sent nothing for ${REQUEST_LIMIT_MS / 60_000} minutes. The API or a gateway in front of it is not responding.`
/** Reports of background work, which an earlier turn's subagent or command may send while a request hangs. */
const TASK_FRAMES = new Set(["task_started", "task_progress", "task_updated", "task_notification", "background_tasks_changed"])

/** A request waiting for the user, with what Claude asked. */
interface ClaudeRequest extends OpenRequest<PermissionResult> {
  readonly tool: string
  readonly input: Record<string, unknown>
  readonly suggestions: RequestSuggestions
}

/** One Claude conversation. It starts Claude Code on the first message, closes it once it sits idle, and starts it again on the next message. */
export class ClaudeSession implements DriverSession {
  /** Each query reads its own inbox. A failed query's input loop may still wait on its inbox, and must not take the next message. */
  private inbox?: Inbox
  private query?: Query
  private mapper: ThreadMapper
  private subagents: Subagents
  private backgroundTasks: BackgroundTasks
  /** The turn Claude Code starts right after one that ended without a subagent's report. */
  private readonly owed: OwedTurn
  private requests: RequestBroker<PermissionResult, ClaudeRequest>
  private sessionId?: string
  /** The stop the user asked for, while its turn winds down, until its result arrives. */
  private stop: Stop
  private running = false
  /** Set from the first message, while Claude Code is found and started, until the session fails. */
  private started = false
  /** Set once the window closes the session. Closing ends Claude Code's stream, which is no failure. */
  private closed = false
  /** Set from a steered message until Claude Code takes it in, or its turn ends without it. */
  private steering = false
  /**
   * The steered messages Claude Code has not taken in yet, by uuid. It holds one behind a running foreground tool,
   * and one that missed its turn until the next turn names it.
   */
  private waitingSteers: SteerBuffer
  /** Settles once the last steer has gone to Claude Code, so each steer waits for the one before it. */
  private lastSteer: Promise<void> = Promise.resolve()
  private settings: RunSettings
  /** Where the next query resumes, until a turn has run there. Later queries resume at the end, as usual. */
  private resumeAt?: string
  /** The title a `/rename` gave the session, until the command's result applies it. */
  private renamedTo?: string
  /** The mode Claude Code last reported, or the one its process started in. Only a change from it counts as a switch. */
  private reportedMode?: string
  /** EnterWorktree and ExitWorktree calls waiting for their results. */
  private readonly worktreeCalls = new Set<string>()
  /** Set once Claude Code said the conversation to resume is gone, so the failure that follows adds no second error. */
  private lost = false
  /** Closes Claude Code's process once the session has sat idle for `idleMs`. */
  private idleTimer?: ReturnType<typeof setTimeout>
  /** The rules and folders the user allowed for the session. A new process takes them at start, so they outlast the process. */
  private approvals: PermissionUpdate[] = []
  /** Whether Claude Code has jobs that will wake the session later, such as a `/loop`. They live only in its process. */
  private scheduled = false
  /** The file the running Claude Code started from. */
  private startedFrom?: string
  /** Counts from a request to the API until a frame follows it. */
  private readonly unanswered: Silence

  constructor(
    private readonly dir: string,
    private readonly emit: Emit,
    private readonly options: ClaudeSessionOptions,
    private readonly runQuery?: typeof query,
    private readonly idleMs = IDLE_CLOSE_MS,
    requestLimitMs = REQUEST_LIMIT_MS,
    /** Reads the file Claude Code runs from. */
    private readonly codeFile = claudeCodeFile,
    private readonly backgroundMoveMs = BACKGROUND_MOVE_MS,
    private readonly presenter: CometToolPresenter = NULL_PRESENTER,
  ) {
    this.sessionId = options.resume
    this.resumeAt = options.resumeAt
    this.settings = options.settings
    this.mapper = new ThreadMapper(dir, presenter)
    this.stop = new Stop(emit)
    this.requests = new RequestBroker(emit)
    this.waitingSteers = new SteerBuffer(emit, options.onUnsent)
    this.subagents = new Subagents(dir, emit, presenter)
    this.backgroundTasks = new BackgroundTasks(emit)
    this.owed = new OwedTurn(!!options.outputSchema)
    // Claude Code reports no tool calls to this count, and a request that waits for the user sends nothing.
    this.unanswered = new Silence(requestLimitMs, () => this.requests.waiting, () => this.failUnanswered())
  }

  async configure(settings: RunSettings) {
    const newModel = settings.model !== this.settings.model
    this.settings = settings
    if (!this.query) return
    // A model newer than the running Claude Code may need the version an update installed, after T3 Code. An idle
    // process closes, and the next message starts the new version with these settings. Closing a busy one would end its work.
    if (newModel && this.idle && (await this.replaced())) this.closeIdle()
    if (!this.query) return
    await this.query.setModel(sdkModel(settings.model))
    // null drops a flag, so the model's default effort applies again. Speed is always set, as at start.
    await this.query.applyFlagSettings({ effortLevel: settings.effort ? sdkEffort(settings.effort) : null, fastMode: !!settings.fast })
    await this.query.setPermissionMode(settings.permissionMode)
  }

  /** See `DriverSession`. Only a task asks, and its session is ephemeral, so only such a session has Claude Code report its state. */
  owedTurn() {
    return this.owed.wait()
  }

  get busy() {
    return this.running
  }

  send(text: string, images: readonly ImageAttachment[] = []) {
    // Claude Code keeps the message's uuid in the transcript, so the item has the same id live and restored.
    const uuid = crypto.randomUUID()
    this.emit({ kind: "item", item: userItem(uuid, text, images) })
    this.running = true
    this.emit({ kind: "status", busy: true })
    if (!this.started) void this.start()
    this.inbox!.push(userMessage(uuid, text, images))
  }

  /**
   * Sends a message into the running turn. Claude Code reads it once the tool calls in flight end, and goes
   * on with it in the same turn. Priority "now" would cancel those calls and report them as refused by the
   * user, after T3 Code. A turn that ends before the message lands takes it as its next turn instead.
   * A foreground subagent would hold the message until it ends, so the subagents move to the background first.
   */
  steer(text: string, images: readonly ImageAttachment[] = []) {
    if (!this.running) return this.send(text, images)
    const uuid = crypto.randomUUID()
    const item: UserItem = { ...userItem(uuid, text, images, true), waiting: true }
    this.waitingSteers.add(item)
    this.steering = true
    const inbox = this.inbox!
    const message: SDKUserMessage = { ...userMessage(uuid, text, images), priority: "next" }
    this.lastSteer = Promise.all([this.lastSteer, this.moveSubagentsToBackground()]).then(() => {
      // A stop, a failure or a close meanwhile handed the message to the queue, and its inbox may be gone.
      if (this.waitingSteers.has(uuid) && this.inbox === inbox) inbox.push(message)
    })
  }

  /**
   * Asks Claude Code to move each foreground subagent of the turn to the background, after T3 Code. It settles
   * once every move is answered, or after `backgroundMoveMs`. A move that fails or never answers leaves that subagent as it was.
   */
  private moveSubagentsToBackground(): Promise<unknown> {
    const query = this.query
    const calls = this.subagents.foregroundCalls
    if (!query || !calls.length) return Promise.resolve()
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise((resolve) => (timer = setTimeout(resolve, this.backgroundMoveMs)))
    const moves = Promise.allSettled(calls.map((call) => query.backgroundTasks(call)))
    return Promise.race([moves, limit]).finally(() => clearTimeout(timer))
  }

  /** Claude Code reports each command as stopped once it ends. */
  async stopTasks(ids: readonly string[]) {
    await Promise.all(ids.map((id) => this.query?.stopTask(id)))
  }

  async interrupt() {
    if (!this.running || !this.stop.begin()) return
    await this.query?.interrupt()
  }

  /** After a forced stop, the window closes the session, which ends Claude Code. The next message starts a new one on the same thread. */
  forceStop(): boolean {
    if (!this.stop.pending) return false
    this.requests.settleAll(() => ({ behavior: "deny", message: "The session was stopped." }))
    this.endWork()
    this.settleOpen("stopped")
    this.emit({ kind: "item", item: forcedStop() })
    this.queueUnreadSteers()
    this.endTurn()
    return true
  }

  private endTurn() {
    this.unanswered.clear()
    this.stop.clear()
    this.running = false
    this.emit({ kind: "status", busy: false })
    this.waitIdle()
  }

  /** Closing ends Claude Code, so it reads nothing more. */
  close() {
    this.queueUnreadSteers()
    this.closed = true
    clearTimeout(this.idleTimer)
    this.unanswered.clear()
    this.stop.clear()
    this.requests.settleAll(() => ({ behavior: "deny", message: "The session was closed." }))
    this.endWork()
    this.inbox?.close()
    this.query?.close()
  }

  /**
   * Restores the files Claude's tools changed from `messageId` on, from the copies Claude Code kept. A
   * session that has not started opens Claude Code without a message, so nothing reaches the model.
   * Changes made another way, such as through Bash, stay.
   */
  async restoreFiles(messageId: string) {
    if (!this.started) await this.start()
    if (!this.query) throw new Error("Claude Code did not start, so Comet could not restore the files.")
    const result = await this.query.rewindFiles(messageId)
    this.waitIdle()
    if (!result.canRewind) throw new Error(result.error ?? "Claude Code kept no copies of the files from that message.")
  }

  answerPermission(requestId: string, answer: PermissionAnswer) {
    this.answer(requestId, "permission", (input, tool, suggestions) => permissionResult(answer, tool, input, suggestions, this.policyTools))
  }

  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined) {
    this.answer(requestId, "question", (input) => questionResult(input, answers))
  }

  /** Answers an open request of `type`. A stale answer, or one for another kind of request, is ignored. */
  private answer(requestId: string, type: ClaudeRequest["item"]["type"], result: (input: Record<string, unknown>, tool: string, suggestions: RequestSuggestions) => PermissionResult) {
    const request = this.requests.get(requestId)
    if (request?.item.type !== type) return
    const reply = result(request.input, request.tool, request.suggestions)
    if (reply.behavior === "allow") this.approvals.push(...(reply.updatedPermissions ?? []).filter((update) => update.destination === "session"))
    this.requests.settle(request, reply)
    this.waitIdle()
  }

  /**
   * Starts Claude Code on a new inbox. It is marked started before it finds Claude Code, so a message sent
   * meanwhile joins this inbox rather than opening a second session.
   */
  private async start() {
    this.started = true
    this.lost = false
    const tools = this.options.tools
    const connected = Promise.withResolvers<void>()
    const inbox = (this.inbox = new Inbox(tools ? connected.promise : undefined))
    const approved = keptApprovals(this.approvals)
    // Auto-approve only the tools `cometToolPolicy` auto-approves. Every other Comet tool follows the permission mode.
    const allowedTools = [...(tools ? tools.autoApprovedTools.map((name) => `${cometToolPrefix(tools.name)}${name}`) : []), ...approved.allowedTools]
    const env: Record<string, string | undefined> = { ...process.env, ENABLE_CLAUDEAI_MCP_SERVERS: "false", ...(this.options.ephemeral ? REPORT_STATE : {}) }
    let executable: string
    let runQuery: typeof query
    try {
      const [found, sdk] = await Promise.all([claudeCodePath(), this.runQuery ? undefined : claudeSdk()])
      executable = found
      runQuery = this.runQuery ?? sdk!.query
    } catch (error) {
      if (this.closed) return
      if (this.stop.pending) return this.finishStoppedStart()
      return this.fail(error)
    }
    if (this.closed) return
    if (this.stop.pending) return this.finishStoppedStart()
    this.startedFrom = await this.codeFile()
    // The session closed or stopped meanwhile.
    if (this.closed) return
    if (this.stop.pending) return this.finishStoppedStart()
    this.reportedMode = this.settings.permissionMode
    this.query = runQuery({
      prompt: inbox,
      options: {
        pathToClaudeCodeExecutable: executable,
        cwd: this.dir,
        includePartialMessages: true,
        // A subagent's text and thinking reach Comet too, with a one-line status, for its card.
        forwardSubagentText: true,
        agentProgressSummaries: true,
        systemPrompt: { type: "preset", preset: "claude_code", ...(this.options.tools ? { append: this.options.tools.instructions } : {}) },
        ...(allowedTools.length ? { allowedTools } : {}),
        ...(approved.additionalDirectories.length ? { additionalDirectories: approved.additionalDirectories } : {}),
        canUseTool: this.askPermission,
        model: sdkModel(this.settings.model),
        ...(this.settings.effort ? { effort: sdkEffort(this.settings.effort) } : {}),
        // Without a flag, the fastMode the user's settings.json keeps from `/fast` would apply, unseen in the tab.
        // Thinking summaries keep a thought from arriving empty, after T3 Code. The `thinking` option would ask for
        // them too, but it also turns thinking on when the user's settings turn it off.
        settings: { fastMode: !!this.settings.fast, showThinkingSummaries: true },
        permissionMode: this.settings.permissionMode,
        // Full access needs this at start. Passing it always lets a thread switch to Full access later.
        // It allows the mode and does not set it.
        allowDangerouslySkipPermissions: true,
        // Enforce Comet's Strict MCP Gateway: ignore Claude user/project MCP files and claude.ai connectors; `comet` joins via `setMcpServers`.
        ...mcpOptions({}),
        env,
        ...(this.options.ephemeral ? { persistSession: false } : {}),
        ...(this.options.outputSchema ? { outputFormat: { type: "json_schema", schema: { ...this.options.outputSchema } } } : {}),
        ...(this.sessionId ? { resume: this.sessionId } : {}),
        ...(this.sessionId && this.resumeAt ? { resumeSessionAt: this.resumeAt } : {}),
        // Claude Code keeps a copy of each file before its tools edit it, so a rewind can restore them.
        enableFileCheckpointing: true,
        // Claude Code asks whether to compact a large thread that sat idle. The setting answers, so no dialog shows.
        supportedDialogKinds: ["resume_return"],
        onUserDialog: async (request) =>
          request.dialogKind === "resume_return" ? { behavior: "completed", result: this.options.compactIdle() ? "compact" : "continue" } : { behavior: "cancelled" },
        // Comet cannot show an MCP elicitation, so the user made no choice. MCP keeps "decline" for an explicit no.
        onElicitation: async () => ({ action: "cancel" }),
        hooks: { Stop: [{ hooks: [this.readSchedule(inbox)] }] },
      },
    })
    if (tools) void connectTools(this.query, tools).finally(connected.resolve)
    void this.pump(this.query)
  }

  private async pump(running: Query) {
    // Claude Code writes a new session only after its init, after T3 Code. A frame before then, such as the
    // result of a start that failed, may name a session that does not exist, which no message could resume.
    let initialized = false
    try {
      for await (const message of running) {
        // A query the session let go, such as one closed while idle, no longer speaks for it.
        if (this.query !== running) return
        this.watchRequest(message)
        if (message.type === "system" && message.subtype === "init") initialized = true
        // A session Claude Code could not find stays dropped, whatever id the rest of its frames carry.
        if (initialized && message.session_id && message.session_id !== this.sessionId && !this.lost) {
          this.sessionId = message.session_id
          this.options.onSessionId(message.session_id)
        }
        if (message.type === "rate_limit_event") this.options.onRateLimit(message.rate_limit_info)
        if (signsOut(message)) this.options.onSignedOut?.()
        if (message.type === "result" && message.subtype !== "success" && message.errors.some((error) => error.startsWith(CONVERSATION_NOT_FOUND))) this.forget()
        this.markSteersTaken(message)
        this.followRename(message)
        this.followMode(message)
        this.followWorktree(message)
        // OwedTurn must inspect task_notification before subagents.handle marks the subagent complete,
        // so tasks.ts observes the owed wake turn while idle between turns.
        this.owed.handle(message)
        this.subagents.handle(message)
        this.backgroundTasks.handle(message)
        const steer = message.type === "result" ? this.takeSteer(message) : undefined
        if (steer === "cut") {
          const reply = message.type === "result" && message.terminal_reason === "aborted_streaming" ? this.mapper.interruptedReply(Date.now()) : undefined
          if (reply) this.emit({ kind: "item", item: reply })
          continue
        }
        if (message.type === "result") this.settleOpen(this.stop.pending ? "stopped" : "failed")
        for (const event of this.mapper.map(message, Date.now(), !this.running)) {
          // A turn Claude Code starts itself, after a background task, makes the tab busy again.
          if (event.kind === "status" && event.busy) this.running = true
          this.emit(this.stop.pending ? stoppedEvent(event, this.presenter) : event)
        }
        // A compaction changes how much of the context is used, and so does each response of the thread's own, so the
        // meter moves during a long turn. A reading costs Claude Code no request to the API.
        if (message.type === "system" && message.subtype === "compact_boundary") void this.reportContext(running)
        if (message.type === "stream_event" && !message.parent_tool_use_id && message.event.type === "message_delta") void this.reportContext(running)
        if (message.type === "result") {
          if (steer === "missed") {
            this.stop.clear()
            this.moveMissedSteers()
            continue
          }
          // A Claude Code that names no messages cannot say which it read, so none goes to the queue once its turn is over.
          if (!echoedUuids(message).length) this.waitingSteers.clear()
          this.endTurn()
          void this.reportContext(running)
          if (this.resumeAt) {
            this.resumeAt = undefined
            this.options.onResumedAt?.()
          }
        }
        // Any frame may end the work that kept the process up, such as a background command.
        if (!this.running || this.idleTimer) this.waitIdle()
      }
      this.streamEnded(running)
    } catch (error) {
      if (!this.closed && this.query === running) this.fail(error)
    }
  }

  /**
   * Claude Code ended its stream without an error, so its process is gone, after T3 Code. A turn it was
   * running would stay busy, and the next message would go to an inbox nothing reads, so the session lets
   * the query go and the next message starts Claude Code again.
   */
  private streamEnded(running: Query) {
    if (this.closed || this.query !== running) return
    if (this.running) return this.fail(new Error("Claude Code exited before it finished the turn."))
    // Its background subagents end with it, and no turn of its own will report them, so the thread says why.
    if (this.subagents.running) this.emit({ kind: "item", item: errorItem(new Error(SUBAGENTS_LOST)) })
    this.release()
  }

  /**
   * Ends the session after an error, which shows in the thread. The next message starts it again. A failure
   * after Claude Code said the conversation is gone adds no error of its own, since the thread already says why.
   */
  private fail(error: unknown) {
    this.steering = false
    this.requests.settleAll(() => ({ behavior: "deny", message: "The session failed." }))
    this.settleOpen(this.stop.pending ? "stopped" : "failed")
    if (!this.lost && errorMessage(error).includes(CONVERSATION_NOT_FOUND)) this.forget()
    else if (!this.lost) this.emit({ kind: "item", item: errorItem(error) })
    this.queueUnreadSteers()
    this.endTurn()
    this.release()
  }

  /** Shows each tool call, compaction, or streaming reply left open as unfinished when the turn ends. */
  private settleOpen(end: "failed" | "stopped") {
    for (const item of this.mapper.settleOpen(end)) this.emit({ kind: "item", item })
  }

  /** Completes a turn that was interrupted while Claude Code was still starting up. */
  private finishStoppedStart() {
    this.emit({ kind: "item", item: { type: "result", id: resultId(crypto.randomUUID()), durationMs: 0, isError: false, stopped: true } })
    this.queueUnreadSteers()
    this.endTurn()
    this.release()
  }

  /**
   * Drops a session Claude Code could not find to resume (`CONVERSATION_NOT_FOUND`), after T3 Code. Resuming it again would fail every
   * message, so the next message starts a new Claude session in this tab, and the tab forgets the old one.
   */
  private forget() {
    if (this.lost) return
    this.lost = true
    this.sessionId = undefined
    this.resumeAt = undefined
    this.options.onSessionLost?.()
    this.emit({ kind: "item", item: errorItem(conversationLost("Claude Code")) })
  }

  /** Whether an update replaced the Claude Code that runs. A file that cannot be read counts as no update. */
  private async replaced() {
    const now = await this.codeFile()
    return !!this.startedFrom && !!now && now !== this.startedFrom
  }

  /** Counts from each request to the API, and stops at any frame after it but a report of background work. */
  private watchRequest(message: SDKMessage) {
    if (message.type === "system" && message.subtype === "status" && message.status === "requesting") return this.unanswered.restart()
    if (message.type !== "system" || !TASK_FRAMES.has(message.subtype)) this.unanswered.clear()
  }

  /** Fails the turn whose request went unanswered, and ends Claude Code, which still waits on it. */
  private failUnanswered() {
    const running = this.query
    if (!running) return
    this.fail(new Error(REQUEST_UNANSWERED))
    running.close()
  }

  /** Lets the query go, so the next message starts Claude Code again. */
  private release() {
    clearTimeout(this.idleTimer)
    this.unanswered.clear()
    this.endWork()
    this.inbox?.close()
    this.query = undefined
    this.started = false
  }

  /**
   * What a result means for a steered message that waits. A result that only ends the step the message
   * cut short is not the turn's, and the turn goes on with the message. Any other result came before the
   * message landed, so the message starts the next turn and the tab stays busy.
   */
  private takeSteer(result: Extract<SDKMessage, { type: "result" }>): "cut" | "missed" | undefined {
    if (!this.steering) return undefined
    this.steering = false
    const cut = result.terminal_reason === "aborted_streaming" || result.terminal_reason === "aborted_tools"
    return cut && !this.stop.pending ? "cut" : "missed"
  }

  /**
   * Shows each steered message Claude Code has taken in as no longer waiting, after T3 Code. Each frame of a turn
   * names the messages the turn has read so far, so the first frame that names a steer shows it was taken.
   */
  private markSteersTaken(message: SDKMessage) {
    if (this.waitingSteers.empty) return
    for (const uuid of echoedUuids(message)) this.waitingSteers.take(uuid)
  }

  /**
   * Moves each steered message the turn ended without to after the turn's result, after T3 Code. Claude
   * Code starts the next turn with it, so it shows as that turn's first message, and not as a steer.
   */
  private moveMissedSteers() {
    const moved = this.waitingSteers.values().map(({ waiting: _, steered: __, ...item }) => item)
    if (!moved.length) return
    this.waitingSteers.clear()
    this.emit({ kind: "items.remove", ids: moved.map((item) => item.id) })
    // It stays unread until the next turn names it, so Claude Code exiting before then queues it.
    for (const item of moved) this.waitingSteers.add(item)
  }

  /**
   * Hands each steered message Claude Code has not read to the window's queue, where the user can send,
   * edit or drop it. The turn ended without it: Claude Code exited, a Force stop cut it off, or the session
   * closed. A steer that waited behind a stop goes too. The window holds the queue once the turn ends, as after
   * any stop or error, so nothing sends it by itself. It goes before the turn ends, since an empty queue is not held.
   */
  private queueUnreadSteers() {
    this.waitingSteers.returnToQueue()
  }

  /**
   * Reports the folder the session moved to after Claude Code's EnterWorktree or ExitWorktree. Each tool's
   * result names the worktree, and ExitWorktree's also names the folder the session went back to.
   */
  private followWorktree(message: SDKMessage) {
    if ((message.type !== "assistant" && message.type !== "user") || message.parent_tool_use_id || typeof message.message.content === "string") return
    for (const block of message.message.content) {
      // A subagent's result names a worktree too, so only these two tools' calls count.
      if (block.type === "tool_use" && WORKTREE_TOOLS.has(block.name)) this.worktreeCalls.add(block.id)
      if (block.type !== "tool_result" || !this.worktreeCalls.delete(block.tool_use_id) || block.is_error) continue
      const result = (message as { tool_use_result?: { worktreePath?: unknown; originalCwd?: unknown } }).tool_use_result
      const dir = typeof result?.originalCwd === "string" ? result.originalCwd : result?.worktreePath
      if (typeof dir === "string") this.options.onMoved?.(dir)
    }
  }

  /**
   * Tells the tab a mode Claude Code switched to by itself, such as one the user picked as plan mode ended.
   * A report Claude Code sent before it took the tab's new mode only repeats the old one, so it changes nothing.
   * A mode Comet does not offer, such as plan, leaves the tab's, which the next change of settings puts back.
   * Claude Code that cannot start in Auto starts lower and says so only in its init, after T3 Code. It does not
   * say why, so the notice names the likely causes.
   */
  private followMode(message: SDKMessage) {
    if (message.type !== "system" || (message.subtype !== "status" && message.subtype !== "init") || !message.permissionMode || message.permissionMode === this.reportedMode) return
    this.reportedMode = message.permissionMode
    const mode = PERMISSION_MODES.find((found) => found === message.permissionMode)
    if (!mode || mode === this.settings.permissionMode) return
    if (message.subtype === "init" && this.settings.permissionMode === "auto") this.emit({ kind: "item", item: { type: "notice", id: `${message.uuid}:mode`, text: AUTO_REFUSED, warning: true } })
    this.settings = { ...this.settings, permissionMode: mode }
    this.options.onModeChanged?.(mode)
  }

  /**
   * Reports the session's new title after a `/rename`, after T3 Code. Claude Code reports the new title, then the command's
   * result. It has already saved the title with the thread. The SDK does not type the title frame.
   */
  private followRename(message: SDKMessage) {
    const frame = message as { type: string; subtype?: string; title?: unknown; local_command?: unknown }
    if (frame.type === "system" && frame.subtype === "session_title_changed" && typeof frame.title === "string") {
      this.renamedTo = frame.title.trim() || undefined
    }
    if (frame.type === "result" && frame.local_command === "rename" && this.renamedTo) {
      this.options.onRenamed?.(this.renamedTo)
      this.renamedTo = undefined
    }
  }

  /**
   * Whether Claude Code's process may close. It may not while a turn runs, a request waits or a stop is
   * pending, nor while background work runs or a job is scheduled, which would end with it. A session that
   * leaves no transcript cannot resume, so its process stays.
   */
  /** Comet's MCP server for the approval rule. With no tools, the presenter's server name, with nothing auto-approved. */
  private get policyTools() {
    return this.options.tools ?? { name: this.presenter.serverName, autoApprovedTools: [] }
  }

  private get idle() {
    const working = this.running || this.stop.pending || this.requests.waiting || this.subagents.running || this.backgroundTasks.running || this.scheduled
    return !!this.query && !working && !this.options.ephemeral
  }

  /** Starts the idle wait again, if the session is idle now. Each call restarts it, so the wait counts from the last activity. */
  private waitIdle() {
    clearTimeout(this.idleTimer)
    if (this.idle) this.idleTimer = setTimeout(() => this.closeIdle(), this.idleMs)
  }

  /**
   * Closes Claude Code's process after it sat idle, after T3 Code. The thread stays as it is. The next message
   * starts a process that resumes the same session, with the session's settings and approvals.
   */
  private closeIdle() {
    const running = this.query
    if (!running || !this.idle) return
    this.release()
    running.close()
  }

  /** Claude Code's process is gone or going, and the subagents, commands and jobs it ran in the background end with it. */
  private endWork() {
    this.scheduled = false
    this.subagents.stopRunning()
    this.backgroundTasks.clear()
    this.owed.settle()
  }

  /**
   * A Stop hook that records whether Claude Code has jobs scheduled, after T3 Code. Claude Code lists CronCreate,
   * ScheduleWakeup and `/loop` jobs only to this hook, in full at the end of each turn, before the turn's result.
   * The hook belongs to the query that reads `inbox`, so a query the session let go records nothing.
   */
  private readSchedule(inbox: Inbox): HookCallback {
    return async (input) => {
      if (this.inbox === inbox && input.hook_event_name === "Stop" && input.session_crons) this.scheduled = input.session_crons.length > 0
      return {}
    }
  }

  private async reportContext(running: Query) {
    try {
      this.emit({ kind: "context", reading: await readContext(running) })
    } catch {
      // Context usage is extra information. A turn still counts as done without it.
    }
  }

  /**
   * A request shows as its own item until it is answered. Its id differs from the tool call's, which
   * shows separately. An AskUserQuestion call asks its questions, and any other tool asks for approval.
   */
  private askPermission: CanUseTool = (tool, input, options) =>
    new Promise((resolve) => {
      const item = tool === ASK_USER_QUESTION ? questionItem(input, options.toolUseID) : permissionItem(tool, input, options, this.policyTools)
      let request!: ClaudeRequest
      const onAbort = () => {
        this.requests.settle(request, { behavior: "deny", message: "The request was cancelled." })
        this.waitIdle()
      }
      const finish = (result: PermissionResult) => {
        options.signal.removeEventListener("abort", onAbort)
        resolve(result)
      }
      request = { item, tool, input, suggestions: options.suggestions, resolve: finish }
      this.requests.add(request)
      // An interrupted turn cancels its request.
      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener("abort", onAbort, { once: true })
    })
}

/**
 * An event of a turn the user is stopping. Its result says it was stopped, so the thread can tell it from
 * one that finished. A compaction or a tool call that fails because of the stop was stopped, not failed.
 * Claude Code marks a tool call that a stop cut off as rejected by the user, as it marks one the user
 * declined, so only the stop tells them apart.
 */
function stoppedEvent(event: ThreadEvent, presenter: CometToolPresenter): ThreadEvent {
  if (event.kind !== "item") return event
  const item = event.item
  if (item.type === "result") return { ...event, item: { ...item, stopped: true } }
  if (item.type === "compaction" && item.status === "failed") return { ...event, item: { type: "compaction", id: item.id, status: "stopped" } }
  if (item.type === "tool" && item.result?.isError) return { ...event, item: toolStep({ ...item, result: { ...item.result, stopped: true } }, presenter) }
  return event
}

/**
 * The uuids of the user messages a frame says its turn has read. Claude Code stamps them on a turn's init, its
 * replies and its result. The SDK types them on some frames only.
 */
function echoedUuids(message: SDKMessage): readonly string[] {
  const { user_message_uuids: uuids, user_message_uuid: uuid } = message as { user_message_uuids?: unknown; user_message_uuid?: unknown }
  if (Array.isArray(uuids)) return uuids.filter((found): found is string => typeof found === "string")
  return typeof uuid === "string" ? [uuid] : []
}

/**
 * Connects Claude Code to Comet's tools, as an MCP server over HTTP, once it has started, after T3 Code. The SDK
 * writes the `mcpServers` option on Claude Code's command line, where any process could read the token. This
 * request goes over stdin. A start that fails shows in the stream, and a server that fails to connect leaves
 * the session without Comet's tools, so neither stops the first message. With no timeout set, Claude Code ends
 * a call after 60 seconds.
 */
async function connectTools(running: Query, tools: McpEndpoint) {
  try {
    await running.initializationResult()
    await running.setMcpServers({ [tools.name]: { type: "http", url: tools.url, headers: { Authorization: tools.authorization }, timeout: tools.timeoutMs } })
  } catch {
    // Either way the first message goes on, as said above.
  }
}

/** A message for Claude Code. Claude Code keeps its uuid in the transcript. */
const userMessage = (uuid: UUID, text: string, images: readonly ImageAttachment[]): SDKUserMessage => ({ type: "user", message: { role: "user", content: userContent(text, images) }, parent_tool_use_id: null, uuid })

/** A message's content for Claude. Images go before the text, as the API recommends. */
function userContent(text: string, images: readonly ImageAttachment[]) {
  if (!images.length) return text
  const blocks = images.map((image) => ({ type: "image" as const, source: { type: "base64" as const, media_type: image.mediaType, data: image.data } }))
  return [...blocks, ...(text ? [{ type: "text" as const, text }] : [])]
}
