import type { query, CanUseTool, HookCallback, PermissionResult, PermissionUpdate, Query, SDKMessage, SDKRateLimitInfo, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import type { UUID } from "node:crypto"
import { PERMISSION_MODES, type ContextTokenBreakdown, type ImageAttachment, type PermissionAnswer, type RunSettings, type ThreadEvent, type ThreadItem } from "@comet/protocol"
import { NULL_PRESENTER, type DriverHost, type DriverSession, type CometToolPresenter, type Emit, type McpEndpoint, type DriverSessionConfig } from "../../engine/driver"
import { RequestBroker, type OpenRequest } from "../../engine/requests"
import { SteerBuffer } from "../../engine/steers"
import { Stop } from "../../engine/stopping"
import { Silence } from "../../engine/silence"
import { errorMessage } from "../../platform/errors"
import { conversationLost, errorItem, forcedStop, resultId, userItem } from "../../engine/turn-items"
import { readContext, sessionTotalFromResult } from "./context"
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

class Inbox implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = []
  private waiting?: (result: IteratorResult<SDKUserMessage>) => void
  private closed = false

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

export interface ClaudeSessionOptions extends DriverSessionConfig, Pick<DriverHost, "compactIdle"> {
  readonly onRateLimit: (info: SDKRateLimitInfo) => void
  readonly onSignedOut?: () => void
}

type RequestSuggestions = Parameters<CanUseTool>[2]["suggestions"]
type UserItem = Extract<ThreadItem, { type: "user" }>

const SUBAGENTS_LOST = "Claude Code exited before its subagents finished."
const AUTO_REFUSED = "Claude Code did not start in Auto, so it asks before more of its actions. A setting may turn auto mode off, or the model may have none."
const WORKTREE_TOOLS = new Set(["EnterWorktree", "ExitWorktree"])
const IDLE_CLOSE_MS = 20 * 60_000
const REQUEST_LIMIT_MS = 10 * 60_000
const BACKGROUND_MOVE_MS = 5_000
const REQUEST_UNANSWERED = `Claude sent nothing for ${REQUEST_LIMIT_MS / 60_000} minutes. The API or a gateway in front of it is not responding.`
const TASK_FRAMES = new Set(["task_started", "task_progress", "task_updated", "task_notification", "background_tasks_changed"])

interface ClaudeRequest extends OpenRequest<PermissionResult> {
  readonly tool: string
  readonly input: Record<string, unknown>
  readonly suggestions: RequestSuggestions
}

export class ClaudeSession implements DriverSession {
  // A failed query's input loop may still wait on its inbox, so each query gets its own.
  private inbox?: Inbox
  private query?: Query
  private mapper: ThreadMapper
  private subagents: Subagents
  private backgroundTasks: BackgroundTasks
  private readonly owed: OwedTurn
  private requests: RequestBroker<PermissionResult, ClaudeRequest>
  private sessionId?: string
  private stop: Stop
  private running = false
  private started = false
  private closed = false
  private steering = false
  private waitingSteers: SteerBuffer
  private lastSteer: Promise<void> = Promise.resolve()
  private settings: RunSettings
  private resumeAt?: string
  private renamedTo?: string
  private reportedMode?: string
  private readonly worktreeCalls = new Set<string>()
  private lost = false
  private idleTimer?: ReturnType<typeof setTimeout>
  private approvals: PermissionUpdate[] = []
  private scheduled = false
  private startedFrom?: string
  private sessionTotal?: ContextTokenBreakdown
  private readonly unanswered: Silence

  constructor(
    private readonly dir: string,
    private readonly emit: Emit,
    private readonly options: ClaudeSessionOptions,
    private readonly runQuery?: typeof query,
    private readonly idleMs = IDLE_CLOSE_MS,
    requestLimitMs = REQUEST_LIMIT_MS,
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
    this.unanswered = new Silence(requestLimitMs, () => this.requests.waiting, () => this.failUnanswered())
  }

  async configure(settings: RunSettings) {
    const newModel = settings.model !== this.settings.model
    this.settings = settings
    if (!this.query) return
    if (newModel && this.idle && (await this.replaced())) this.closeIdle()
    if (!this.query) return
    await this.query.setModel(sdkModel(settings.model))
    // null drops a flag so the model's default effort applies again.
    await this.query.applyFlagSettings({ effortLevel: settings.effort ? sdkEffort(settings.effort) : null, fastMode: !!settings.fast })
    await this.query.setPermissionMode(settings.permissionMode)
  }

  owedTurn() {
    return this.owed.wait()
  }

  get busy() {
    return this.running
  }

  send(text: string, images: readonly ImageAttachment[] = []) {
    const uuid = crypto.randomUUID()
    this.emit({ kind: "item", item: userItem(uuid, text, images) })
    this.running = true
    this.emit({ kind: "status", busy: true })
    if (!this.started) void this.start()
    this.inbox!.push(userMessage(uuid, text, images))
  }

  // Priority "now" would cancel in-flight tool calls and report them as refused by the user.
  steer(text: string, images: readonly ImageAttachment[] = []) {
    if (!this.running) return this.send(text, images)
    const uuid = crypto.randomUUID()
    const item: UserItem = { ...userItem(uuid, text, images, true), waiting: true }
    this.waitingSteers.add(item)
    this.steering = true
    const inbox = this.inbox!
    const message: SDKUserMessage = { ...userMessage(uuid, text, images), priority: "next" }
    this.lastSteer = Promise.all([this.lastSteer, this.moveSubagentsToBackground()]).then(() => {
      if (this.waitingSteers.has(uuid) && this.inbox === inbox) inbox.push(message)
    })
  }

  private moveSubagentsToBackground(): Promise<unknown> {
    const query = this.query
    const calls = this.subagents.foregroundCalls
    if (!query || !calls.length) return Promise.resolve()
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise((resolve) => (timer = setTimeout(resolve, this.backgroundMoveMs)))
    const moves = Promise.allSettled(calls.map((call) => query.backgroundTasks(call)))
    return Promise.race([moves, limit]).finally(() => clearTimeout(timer))
  }

  async stopTasks(ids: readonly string[]) {
    await Promise.all(ids.map((id) => this.query?.stopTask(id)))
  }

  async interrupt() {
    if (!this.running || !this.stop.begin()) return
    await this.query?.interrupt()
  }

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
    this.steering = false
    this.unanswered.clear()
    this.stop.clear()
    this.running = false
    this.emit({ kind: "status", busy: false })
    this.waitIdle()
  }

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

  private answer(requestId: string, type: ClaudeRequest["item"]["type"], result: (input: Record<string, unknown>, tool: string, suggestions: RequestSuggestions) => PermissionResult) {
    const request = this.requests.get(requestId)
    if (request?.item.type !== type) return
    const reply = result(request.input, request.tool, request.suggestions)
    if (reply.behavior === "allow") this.approvals.push(...(reply.updatedPermissions ?? []).filter((update) => update.destination === "session"))
    this.requests.settle(request, reply)
    this.waitIdle()
  }

  private async start() {
    this.started = true
    this.lost = false
    const tools = this.options.tools
    const connected = Promise.withResolvers<void>()
    const inbox = (this.inbox = new Inbox(tools ? connected.promise : undefined))
    const approved = keptApprovals(this.approvals)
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
    if (this.closed) return
    if (this.stop.pending) return this.finishStoppedStart()
    this.reportedMode = this.settings.permissionMode
    this.query = runQuery({
      prompt: inbox,
      options: {
        pathToClaudeCodeExecutable: executable,
        cwd: this.dir,
        includePartialMessages: true,
        forwardSubagentText: true,
        agentProgressSummaries: true,
        systemPrompt: { type: "preset", preset: "claude_code", ...(this.options.tools ? { append: this.options.tools.instructions } : {}) },
        ...(allowedTools.length ? { allowedTools } : {}),
        ...(approved.additionalDirectories.length ? { additionalDirectories: approved.additionalDirectories } : {}),
        canUseTool: this.askPermission,
        model: sdkModel(this.settings.model),
        ...(this.settings.effort ? { effort: sdkEffort(this.settings.effort) } : {}),
        // Always set fastMode, or the user's `/fast` from settings.json applies unseen. The `thinking` option would turn thinking on against settings.
        settings: { fastMode: !!this.settings.fast, showThinkingSummaries: true },
        permissionMode: this.settings.permissionMode,
        allowDangerouslySkipPermissions: true,
        ...mcpOptions({}),
        env,
        ...(this.options.ephemeral ? { persistSession: false } : {}),
        ...(this.options.outputSchema ? { outputFormat: { type: "json_schema", schema: { ...this.options.outputSchema } } } : {}),
        ...(this.sessionId ? { resume: this.sessionId } : {}),
        ...(this.sessionId && this.resumeAt ? { resumeSessionAt: this.resumeAt } : {}),
        enableFileCheckpointing: true,
        supportedDialogKinds: ["resume_return"],
        onUserDialog: async (request) =>
          request.dialogKind === "resume_return" ? { behavior: "completed", result: this.options.compactIdle() ? "compact" : "continue" } : { behavior: "cancelled" },
        onElicitation: async () => ({ action: "cancel" }),
        hooks: { Stop: [{ hooks: [this.readSchedule(inbox)] }] },
      },
    })
    if (tools) void connectTools(this.query, tools).finally(connected.resolve)
    void this.pump(this.query)
  }

  private async pump(running: Query) {
    let initialized = false
    try {
      for await (const message of running) {
        if (this.query !== running) return
        this.watchRequest(message)
        if (message.type === "system" && message.subtype === "init") initialized = true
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
        this.owed.handle(message)
        this.subagents.handle(message)
        this.backgroundTasks.handle(message)
        if (message.type === "result") {
          const nextTotal = sessionTotalFromResult(message)
          if (nextTotal) this.sessionTotal = nextTotal
        }
        const steer = message.type === "result" ? this.takeSteer(message) : undefined
        if (steer === "cut") {
          const reply = message.type === "result" && message.terminal_reason === "aborted_streaming" ? this.mapper.interruptedReply(Date.now()) : undefined
          if (reply) this.emit({ kind: "item", item: reply })
          continue
        }
        if (message.type === "result") this.settleOpen(this.stop.pending ? "stopped" : "failed")
        for (const event of this.mapper.map(message, Date.now(), !this.running)) {
          if (event.kind === "status" && event.busy) this.running = true
          this.emit(this.stop.pending ? stoppedEvent(event, this.presenter) : event)
        }
        if (message.type === "system" && message.subtype === "compact_boundary") void this.reportContext(running)
        if (message.type === "stream_event" && !message.parent_tool_use_id && message.event.type === "message_delta") void this.reportContext(running)
        if (message.type === "result") {
          if (steer === "missed") {
            this.stop.clear()
            this.moveMissedSteers()
            continue
          }
          if (!echoedUuids(message).length) this.waitingSteers.clear()
          this.endTurn()
          void this.reportContext(running)
          if (this.resumeAt) {
            this.resumeAt = undefined
            this.options.onResumedAt?.()
          }
        }
        if (!this.running || this.idleTimer) this.waitIdle()
      }
      this.streamEnded(running)
    } catch (error) {
      if (!this.closed && this.query === running) this.fail(error)
    }
  }

  private streamEnded(running: Query) {
    if (this.closed || this.query !== running) return
    if (this.running) return this.fail(new Error("Claude Code exited before it finished the turn."))
    if (this.subagents.running) this.emit({ kind: "item", item: errorItem(new Error(SUBAGENTS_LOST)) })
    this.release()
  }

  private fail(error: unknown) {
    this.requests.settleAll(() => ({ behavior: "deny", message: "The session failed." }))
    this.settleOpen(this.stop.pending ? "stopped" : "failed")
    if (!this.lost && errorMessage(error).includes(CONVERSATION_NOT_FOUND)) this.forget()
    else if (!this.lost) this.emit({ kind: "item", item: errorItem(error) })
    this.queueUnreadSteers()
    this.endTurn()
    this.release()
  }

  private settleOpen(end: "failed" | "stopped") {
    for (const item of this.mapper.settleOpen(end)) this.emit({ kind: "item", item })
  }

  private finishStoppedStart() {
    this.emit({ kind: "item", item: { type: "result", id: resultId(crypto.randomUUID()), durationMs: 0, isError: false, stopped: true } })
    this.queueUnreadSteers()
    this.endTurn()
    this.release()
  }

  // Resuming a session Claude Code cannot find fails every message, so drop it and start a new one.
  private forget() {
    if (this.lost) return
    this.lost = true
    this.sessionId = undefined
    this.resumeAt = undefined
    this.sessionTotal = undefined
    this.options.onSessionLost?.()
    this.emit({ kind: "item", item: errorItem(conversationLost("Claude Code")) })
  }

  private async replaced() {
    const now = await this.codeFile()
    return !!this.startedFrom && !!now && now !== this.startedFrom
  }

  private watchRequest(message: SDKMessage) {
    if (message.type === "system" && message.subtype === "status" && message.status === "requesting") return this.unanswered.restart()
    if (message.type !== "system" || !TASK_FRAMES.has(message.subtype)) this.unanswered.clear()
  }

  private failUnanswered() {
    const running = this.query
    if (!running) return
    this.fail(new Error(REQUEST_UNANSWERED))
    running.close()
  }

  private release() {
    clearTimeout(this.idleTimer)
    this.unanswered.clear()
    this.endWork()
    this.inbox?.close()
    this.query = undefined
    this.started = false
  }

  private takeSteer(result: Extract<SDKMessage, { type: "result" }>): "cut" | "missed" | undefined {
    if (!this.steering) return undefined
    this.steering = false
    const cut = result.terminal_reason === "aborted_streaming" || result.terminal_reason === "aborted_tools"
    if (cut && !this.stop.pending) return "cut"
    // Claude Code can read a steer inside the running turn. Then no next turn comes for it.
    return this.waitingSteers.empty ? undefined : "missed"
  }

  private markSteersTaken(message: SDKMessage) {
    if (this.waitingSteers.empty) return
    for (const uuid of echoedUuids(message)) this.waitingSteers.take(uuid)
  }

  private moveMissedSteers() {
    const moved = this.waitingSteers.values().map(({ waiting: _, steered: __, ...item }) => item)
    if (!moved.length) return
    this.waitingSteers.clear()
    this.emit({ kind: "items.remove", ids: moved.map((item) => item.id) })
    for (const item of moved) this.waitingSteers.add(item)
  }

  private queueUnreadSteers() {
    this.waitingSteers.returnToQueue()
  }

  private followWorktree(message: SDKMessage) {
    if ((message.type !== "assistant" && message.type !== "user") || message.parent_tool_use_id || typeof message.message.content === "string") return
    for (const block of message.message.content) {
      if (block.type === "tool_use" && WORKTREE_TOOLS.has(block.name)) this.worktreeCalls.add(block.id)
      if (block.type !== "tool_result" || !this.worktreeCalls.delete(block.tool_use_id) || block.is_error) continue
      const result = (message as { tool_use_result?: { worktreePath?: unknown; originalCwd?: unknown } }).tool_use_result
      const dir = typeof result?.originalCwd === "string" ? result.originalCwd : result?.worktreePath
      if (typeof dir === "string") this.options.onMoved?.(dir)
    }
  }

  private followMode(message: SDKMessage) {
    if (message.type !== "system" || (message.subtype !== "status" && message.subtype !== "init") || !message.permissionMode || message.permissionMode === this.reportedMode) return
    this.reportedMode = message.permissionMode
    const mode = PERMISSION_MODES.find((found) => found === message.permissionMode)
    if (!mode || mode === this.settings.permissionMode) return
    if (message.subtype === "init" && this.settings.permissionMode === "auto") this.emit({ kind: "item", item: { type: "notice", id: `${message.uuid}:mode`, text: AUTO_REFUSED, warning: true } })
    this.settings = { ...this.settings, permissionMode: mode }
    this.options.onModeChanged?.(mode)
  }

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

  private get policyTools() {
    return this.options.tools ?? { name: this.presenter.serverName, autoApprovedTools: [] }
  }

  private get idle() {
    const working = this.running || this.stop.pending || this.requests.waiting || this.subagents.running || this.backgroundTasks.running || this.scheduled
    return !!this.query && !working && !this.options.ephemeral
  }

  private waitIdle() {
    clearTimeout(this.idleTimer)
    if (this.idle) this.idleTimer = setTimeout(() => this.closeIdle(), this.idleMs)
  }

  private closeIdle() {
    const running = this.query
    if (!running || !this.idle) return
    this.release()
    running.close()
  }

  private endWork() {
    this.scheduled = false
    this.subagents.stopRunning()
    this.backgroundTasks.clear()
    this.owed.settle()
  }

  private readSchedule(inbox: Inbox): HookCallback {
    return async (input) => {
      if (this.inbox === inbox && input.hook_event_name === "Stop" && input.session_crons) this.scheduled = input.session_crons.length > 0
      return {}
    }
  }

  private async reportContext(running: Query) {
    try {
      this.emit({ kind: "context", reading: await readContext(running, this.sessionTotal) })
    } catch {
    }
  }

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
      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener("abort", onAbort, { once: true })
    })
}

function stoppedEvent(event: ThreadEvent, presenter: CometToolPresenter): ThreadEvent {
  if (event.kind !== "item") return event
  const item = event.item
  if (item.type === "result") return { ...event, item: { ...item, stopped: true } }
  if (item.type === "compaction" && item.status === "failed") return { ...event, item: { type: "compaction", id: item.id, status: "stopped" } }
  if (item.type === "tool" && item.result?.isError) return { ...event, item: toolStep({ ...item, result: { ...item.result, stopped: true } }, presenter) }
  return event
}

function echoedUuids(message: SDKMessage): readonly string[] {
  const { user_message_uuids: uuids, user_message_uuid: uuid } = message as { user_message_uuids?: unknown; user_message_uuid?: unknown }
  if (Array.isArray(uuids)) return uuids.filter((found): found is string => typeof found === "string")
  return typeof uuid === "string" ? [uuid] : []
}

async function connectTools(running: Query, tools: McpEndpoint) {
  try {
    await running.initializationResult()
    await running.setMcpServers({ [tools.name]: { type: "http", url: tools.url, headers: { Authorization: tools.authorization }, timeout: tools.timeoutMs } })
  } catch {
  }
}

const userMessage = (uuid: UUID, text: string, images: readonly ImageAttachment[]): SDKUserMessage => ({ type: "user", message: { role: "user", content: userContent(text, images) }, parent_tool_use_id: null, uuid })

function userContent(text: string, images: readonly ImageAttachment[]) {
  if (!images.length) return text
  const blocks = images.map((image) => ({ type: "image" as const, source: { type: "base64" as const, media_type: image.mediaType, data: image.data } }))
  return [...blocks, ...(text ? [{ type: "text" as const, text }] : [])]
}
