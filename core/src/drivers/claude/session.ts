import type { query, CanUseTool, PermissionResult, PermissionUpdate, Query, SDKMessage, SDKRateLimitInfo, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import type { UUID } from "node:crypto"
import { PERMISSION_MODES, type ContextTokenBreakdown, type ImageAttachment, type PermissionAnswer, type RunSettings, type ThreadEvent } from "@comet/protocol"
import { IDLE_CLOSE_MS, NULL_PRESENTER, type CallMeta, type CometToolPresenter, type DriverHost, type DriverSession, type DriverSessionConfig, type Emit } from "../../engine/driver"
import { RequestBroker, type OpenRequest } from "../../engine/requests"
import { Silence } from "../../engine/silence"
import { SteerBuffer } from "../../engine/steers"
import { Stop } from "../../engine/stopping"
import { conversationLost, errorItem, forcedStop, resultId, userItem } from "../../engine/turn-items"
import { AsyncQueue, withTimeout } from "../../platform/abort"
import { errorMessage } from "../../platform/errors"
import { sdkEffort, sdkModel } from "./models"
import { ASK_USER_QUESTION, cometToolPrefix, EXIT_PLAN_MODE, keptApprovals, permissionItem, permissionResult, questionItem, questionResult } from "./requests"
import { claudeCodeFile, claudeCodePath, claudeSdk, mcpOptions } from "./runtime"
import { BackgroundTasks, OwedTurn, REPORT_STATE, Subagents } from "./subagents"
import { CONVERSATION_NOT_FOUND, signsOut, ThreadMapper, toolStep } from "./thread"
import { readContext, sessionTotalFromResult } from "./usage"

export interface ClaudeSessionOptions extends DriverSessionConfig, Pick<DriverHost, "compactIdle"> {
  readonly onRateLimit: (info: SDKRateLimitInfo) => void; readonly onSignedOut?: () => void
}
export interface ClaudeSessionDeps {
  readonly runQuery?: typeof query; readonly idleMs?: number; readonly requestLimitMs?: number
  readonly codeFile?: () => Promise<string | undefined>; readonly backgroundMoveMs?: number; readonly presenter?: CometToolPresenter
}
interface ClaudeRequest extends OpenRequest<PermissionResult> {
  readonly tool: string; readonly input: Record<string, unknown>; readonly suggestions: Parameters<CanUseTool>[2]["suggestions"]
}

const AUTO_REFUSED = "Claude Code did not start in Auto, so it asks before more of its actions. A setting may turn auto mode off, or the model may have none."
const WORKTREE_TOOLS = new Set(["EnterWorktree", "ExitWorktree"])
// Comet cannot see the push notifications of Claude Code's own tool, and has `notify_user` instead.
const DISALLOWED_TOOLS = ["PushNotification"]
// The tools whose calls Comet must trace to a subagent. The hook costs a round trip, so no other tool has it.
const DELEGATE_TOOLS = "(delegate|task_[a-z]+)"
const TASK_FRAMES = new Set(["task_started", "task_progress", "task_updated", "task_notification", "background_tasks_changed"])
const REQUEST_LIMIT_MS = 10 * 60_000, BACKGROUND_MOVE_MS = 5_000

const createRuntime = (dir: string, emit: Emit, options: ClaudeSessionOptions, deps: ClaudeSessionDeps, onSilence: () => void) => {
  const presenter = deps.presenter ?? NULL_PRESENTER, requests = new RequestBroker<PermissionResult, ClaudeRequest>(emit)
  return {
    deps, presenter, requests, mapper: new ThreadMapper(dir, presenter), subagents: new Subagents(dir, emit, presenter),
    bg: new BackgroundTasks(emit), owed: new OwedTurn(!!options.outputSchema, !options.ephemeral), stop: new Stop(emit),
    steers: new SteerBuffer(emit, options.onUnsent), unanswered: new Silence(deps.requestLimitMs ?? REQUEST_LIMIT_MS, () => requests.waiting, onSilence),
  }
}

export class ClaudeSession implements DriverSession {
  // A failed query's input loop may still wait on its inbox, so each query gets its own.
  private inbox?: AsyncQueue<SDKUserMessage>
  private query?: Query
  private idleTimer?: ReturnType<typeof setTimeout>
  private lastSteer: Promise<void> = Promise.resolve()
  private readonly worktreeCalls = new Set<string>()
  private readonly approvals: PermissionUpdate[] = []
  private readonly state = { running: false, started: false, closed: false, steering: false, lost: false, scheduled: false }
  private readonly meta: { id?: string; resumeAt?: string; settings: RunSettings; renamedTo?: string; reportedMode?: string; planApproved?: boolean; startedFrom?: string; total?: ContextTokenBreakdown }
  private readonly rt: ReturnType<typeof createRuntime>
  constructor(private readonly dir: string, private readonly emit: Emit, private readonly options: ClaudeSessionOptions, deps: typeof query | ClaudeSessionDeps = {}) {
    this.meta = { id: options.resume, resumeAt: options.resumeAt, settings: options.settings }
    this.rt = createRuntime(dir, emit, options, typeof deps === "function" ? { runQuery: deps } : deps, () => {
      const running = this.query; if (!running) return
      this.fail(new Error(`Claude sent nothing for ${REQUEST_LIMIT_MS / 60_000} minutes. The API or a gateway in front of it is not responding.`)); running.close()
    })
  }
  get busy() { return this.state.running }
  owedTurn = () => this.rt.owed.wait()
  stopTasks = async (ids: readonly string[]) => { await Promise.all(ids.map((id) => this.query?.stopTask(id))) }
  callerOf = (meta: CallMeta) => this.rt.subagents.callerOf(meta)
  async interrupt() { if (this.state.running && this.rt.stop.begin()) await this.query?.interrupt() }
  async configure(settings: RunSettings) {
    const newModel = settings.model !== this.meta.settings.model
    this.meta.settings = settings
    if (!this.query) return
    const now = newModel && this.idle && this.meta.startedFrom ? await (this.rt.deps.codeFile ?? claudeCodeFile)() : undefined
    if (now && now !== this.meta.startedFrom) { const r = this.query; this.release(); r.close(); return }
    await this.query.setModel(sdkModel(settings.model))
    // null drops a flag so the model's default effort applies again.
    await this.query.applyFlagSettings({ effortLevel: settings.effort ? sdkEffort(settings.effort) : null, fastMode: !!settings.fast })
    await this.query.setPermissionMode(settings.permissionMode)
  }
  send(text: string, images: readonly ImageAttachment[] = []) {
    const uuid = crypto.randomUUID()
    this.emit({ kind: "item", item: userItem(uuid, text, images) })
    this.state.running = true; this.emit({ kind: "status", busy: true })
    if (!this.state.started) void this.start()
    this.inbox!.push(userMessage(uuid, text, images))
  }
  // Priority "now" would cancel in-flight tool calls and report them as refused by the user.
  steer(text: string, images: readonly ImageAttachment[] = []) {
    if (!this.state.running) return this.send(text, images)
    const uuid = crypto.randomUUID(), inbox = this.inbox!, message: SDKUserMessage = { ...userMessage(uuid, text, images), priority: "next" }
    this.rt.steers.add({ ...userItem(uuid, text, images, true), waiting: true }); this.state.steering = true
    const calls = this.query ? this.rt.subagents.foregroundCalls : []
    const move = calls.length ? withTimeout(Promise.allSettled(calls.map((c) => this.query!.backgroundTasks(c))), this.rt.deps.backgroundMoveMs ?? BACKGROUND_MOVE_MS, () => new Error()).catch(() => undefined) : Promise.resolve()
    this.lastSteer = Promise.all([this.lastSteer, move]).then(() => { if (this.rt.steers.has(uuid) && this.inbox === inbox) inbox.push(message) })
  }
  forceStop(): boolean {
    if (!this.rt.stop.pending) return false
    this.rt.requests.settleAll(() => ({ behavior: "deny", message: "The session was stopped." }))
    this.endWork(); this.settleOpen("stopped"); this.emit({ kind: "item", item: forcedStop() }); this.rt.steers.returnToQueue(); this.endTurn()
    return true
  }
  close() {
    this.rt.steers.returnToQueue(); this.state.closed = true; clearTimeout(this.idleTimer); this.rt.unanswered.clear(); this.rt.stop.clear()
    this.rt.requests.settleAll(() => ({ behavior: "deny", message: "The session was closed." }))
    this.endWork(); this.inbox?.close(); this.query?.close()
  }
  async restoreFiles(messageId: string) {
    if (!this.state.started) await this.start()
    if (!this.query) throw new Error("Claude Code did not start, so Comet could not restore the files.")
    const result = await this.query.rewindFiles(messageId); this.waitIdle()
    if (!result.canRewind) throw new Error(result.error ?? "Claude Code kept no copies of the files from that message.")
  }
  answerPermission(requestId: string, answer: PermissionAnswer) {
    this.rt.requests.answerPermission(requestId, answer, (r, a) => permissionResult(a, r.tool, r.input, r.suggestions, this.policyTools), (asked, reply) => { if (asked.tool === EXIT_PLAN_MODE && reply.behavior === "allow") this.meta.planApproved = true; this.afterAnswer(reply) })
  }
  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined) {
    this.rt.requests.answerQuestion(requestId, answers, (r, a) => questionResult(r.input, a), (_, r) => this.afterAnswer(r))
  }
  private afterAnswer(reply: PermissionResult) {
    if (reply.behavior === "allow") this.approvals.push(...(reply.updatedPermissions ?? []).filter((u) => u.destination === "session"))
    this.waitIdle()
  }

  private async start() {
    this.state.started = true; this.state.lost = false
    const tools = this.options.tools, connected = Promise.withResolvers<void>(), inbox = (this.inbox = new AsyncQueue<SDKUserMessage>())
    const approved = keptApprovals(this.approvals)
    const allowedTools = [...(tools ? tools.autoApprovedTools.map((n) => `${cometToolPrefix(tools.name)}${n}`) : []), ...approved.allowedTools]
    const aborted = () => {
      if (this.state.closed) return true
      if (!this.rt.stop.pending) return false
      this.emit({ kind: "item", item: { type: "result", id: resultId(crypto.randomUUID()), durationMs: 0, isError: false, stopped: true } })
      this.finishFailure(); return true
    }
    const resolved = await Promise.all([claudeCodePath(), this.rt.deps.runQuery ? undefined : claudeSdk()]).catch((error) => { if (!aborted()) this.fail(error); return undefined })
    if (!resolved || aborted()) return
    this.meta.startedFrom = await (this.rt.deps.codeFile ?? claudeCodeFile)()
    if (aborted()) return
    const { settings, id, resumeAt } = this.meta; this.meta.reportedMode = settings.permissionMode
    this.query = (this.rt.deps.runQuery ?? resolved[1]!.query)({
      prompt: tools ? gated(connected.promise, inbox) : inbox,
      options: {
        pathToClaudeCodeExecutable: resolved[0], cwd: this.dir, includePartialMessages: true, forwardSubagentText: true, agentProgressSummaries: true,
        systemPrompt: { type: "preset", preset: "claude_code", ...(tools ? { append: tools.instructions } : {}) },
        disallowedTools: DISALLOWED_TOOLS, ...(allowedTools.length ? { allowedTools } : {}), ...(approved.additionalDirectories.length ? { additionalDirectories: approved.additionalDirectories } : {}),
        canUseTool: this.askPermission, model: sdkModel(settings.model), ...(settings.effort ? { effort: sdkEffort(settings.effort) } : {}),
        // Always set fastMode, or the user's `/fast` from settings.json applies unseen. The `thinking` option would turn thinking on against settings.
        // Without useAutoModeDuringPlan off, Claude Code's own classifier passes shell commands in plan mode and nobody is asked. A session can go into plan mode later.
        settings: { fastMode: !!settings.fast, showThinkingSummaries: true, useAutoModeDuringPlan: false }, permissionMode: settings.permissionMode, allowDangerouslySkipPermissions: true, ...mcpOptions({}),
        env: { ...process.env, ENABLE_CLAUDEAI_MCP_SERVERS: "false", ...(this.options.reportsIdle ? REPORT_STATE : {}) }, ...(this.options.ephemeral ? { persistSession: false } : {}),
        ...(this.options.outputSchema ? { outputFormat: { type: "json_schema", schema: { ...this.options.outputSchema } } } : {}),
        ...(id ? { resume: id } : {}), ...(id && resumeAt ? { resumeSessionAt: resumeAt } : {}), enableFileCheckpointing: true, supportedDialogKinds: ["resume_return"],
        onUserDialog: async (req) => req.dialogKind === "resume_return" ? { behavior: "completed", result: this.options.compactIdle() ? "compact" : "continue" } : { behavior: "cancelled" },
        onElicitation: async () => ({ action: "cancel" }),
        hooks: {
          Stop: [{ hooks: [async (input) => { if (this.inbox === inbox && input.hook_event_name === "Stop" && input.session_crons) this.state.scheduled = input.session_crons.length > 0; return {} }] }],
          // Claude Code waits for this hook, so Comet knows the caller before the call comes.
          ...(tools ? { PreToolUse: [{ matcher: `^${cometToolPrefix(tools.name)}${DELEGATE_TOOLS}$`, hooks: [async (input) => { if (this.inbox === inbox && input.hook_event_name === "PreToolUse" && input.agent_id) this.rt.subagents.calls(input.tool_use_id, input.agent_id); return {} }] }] } : {}),
        },
      },
    })
    // Register Comet MCP tools after start so the auth token never lands on Claude Code's command line.
    if (tools) {
      const running = this.query
      const warnTools = (why: string) => {
        if (this.query === running && !this.state.closed) {
          this.emit({ kind: "item", item: { type: "notice", id: `comet-tools:${crypto.randomUUID()}`, text: `Comet could not connect its tools to Claude Code: ${why}`, warning: true } })
        }
      }
      void running.initializationResult()
        .then(
          () =>
            running
              .setMcpServers({ [tools.name]: { type: "http", url: tools.url, headers: { Authorization: tools.authorization }, timeout: tools.timeoutMs } })
              .then(
                (result) => { const err = result?.errors?.[tools.name]; if (err) warnTools(err) },
                (error) => warnTools(errorMessage(error)),
              ),
          () => undefined,
        )
        .finally(connected.resolve)
    }
    void this.pump(this.query)
  }

  private async pump(running: Query) {
    let initialized = false
    try {
      for await (const message of running) {
        if (this.query !== running) return
        if (message.type === "system" && message.subtype === "status" && message.status === "requesting") this.rt.unanswered.restart()
        else if (message.type !== "system" || !TASK_FRAMES.has(message.subtype)) this.rt.unanswered.clear()
        if (message.type === "system" && message.subtype === "init") initialized = true
        if (initialized && message.session_id && message.session_id !== this.meta.id && !this.state.lost) { this.meta.id = message.session_id; this.options.onSessionId(message.session_id) }
        if (message.type === "rate_limit_event") this.options.onRateLimit(message.rate_limit_info)
        if (signsOut(message)) this.options.onSignedOut?.()
        if (!this.rt.steers.empty) for (const uuid of echoedUuids(message)) this.rt.steers.take(uuid)
        if (message.type === "result" || (message.type === "assistant" && !message.parent_tool_use_id)) this.leaveRewind()
        this.followMeta(message); this.rt.owed.handle(message); this.rt.subagents.handle(message); this.rt.bg.handle(message)
        if (message.type === "result") {
          if (message.subtype !== "success" && message.errors.some((e) => e.startsWith(CONVERSATION_NOT_FOUND))) this.forget()
          this.meta.total = sessionTotalFromResult(message) ?? this.meta.total
          const steer = this.takeSteer(message)
          if (steer === "cut") { const r = message.terminal_reason === "aborted_streaming" ? this.rt.mapper.interruptedReply(Date.now()) : undefined; if (r) this.emit({ kind: "item", item: r }); continue }
          this.settleOpen(this.rt.stop.pending ? "stopped" : "failed")
          this.emitMapped(message)
          if (steer === "missed") { this.rt.stop.clear(); this.moveMissedSteers(); continue }
          if (!echoedUuids(message).length) this.rt.steers.clear()
          this.endTurn(); void this.reportContext(running)
        } else {
          this.emitMapped(message)
          if ((message.type === "system" && message.subtype === "compact_boundary") || (message.type === "stream_event" && !message.parent_tool_use_id && message.event.type === "message_delta")) void this.reportContext(running)
        }
        if (!this.state.running || this.idleTimer) this.waitIdle()
      }
      if (this.state.closed || this.query !== running) return
      if (this.state.running) return this.fail(new Error("Claude Code exited before it finished the turn."))
      this.options.onExit?.("Claude Code exited.")
      if (this.rt.subagents.running) this.emit({ kind: "item", item: errorItem(new Error("Claude Code exited before its subagents finished.")) })
      this.release()
    } catch (error) { if (!this.state.closed && this.query === running) this.fail(error) }
  }

  private emitMapped(message: SDKMessage) {
    for (const event of this.rt.mapper.map(message, Date.now(), !this.state.running)) {
      if (event.kind === "status" && event.busy) this.state.running = true
      this.emit(this.rt.stop.pending ? stoppedEvent(event, this.rt.presenter) : event)
    }
  }
  private followMeta(message: SDKMessage) {
    const frame = message as { type: string; subtype?: string; title?: unknown; local_command?: unknown }
    if (frame.type === "system" && frame.subtype === "session_title_changed" && typeof frame.title === "string") this.meta.renamedTo = frame.title.trim() || undefined
    if (frame.type === "result" && frame.local_command === "rename" && this.meta.renamedTo) { this.options.onRenamed?.(this.meta.renamedTo); this.meta.renamedTo = undefined }
    if (message.type === "system" && (message.subtype === "status" || message.subtype === "init") && message.permissionMode && message.permissionMode !== this.meta.reportedMode) {
      this.meta.reportedMode = message.permissionMode
      const mode = PERMISSION_MODES.find((m) => m === message.permissionMode), { planApproved } = this.meta
      this.meta.planApproved = false
      if (mode && mode !== this.meta.settings.permissionMode) {
        if (message.subtype === "init" && this.meta.settings.permissionMode === "auto") this.emit({ kind: "item", item: { type: "notice", id: `${message.uuid}:mode`, text: AUTO_REFUSED, warning: true } })
        this.meta.settings = { ...this.meta.settings, permissionMode: mode }; this.options.onModeChanged?.(mode, planApproved)
      }
    }
    if ((message.type === "assistant" || message.type === "user") && !message.parent_tool_use_id && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (block.type === "tool_use" && WORKTREE_TOOLS.has(block.name)) this.worktreeCalls.add(block.id)
        if (block.type !== "tool_result" || !this.worktreeCalls.delete(block.tool_use_id) || block.is_error) continue
        const res = (message as { tool_use_result?: { worktreePath?: unknown; originalCwd?: unknown } }).tool_use_result
        const dir = typeof res?.originalCwd === "string" ? res.originalCwd : res?.worktreePath
        if (typeof dir === "string") this.options.onMoved?.(dir)
      }
    }
  }

  private endTurn() { this.state.steering = this.state.running = false; this.rt.unanswered.clear(); this.rt.stop.clear(); this.emit({ kind: "status", busy: false }); this.waitIdle() }
  private settleOpen(end: "failed" | "stopped") { for (const item of this.rt.mapper.settleOpen(end)) this.emit({ kind: "item", item }) }
  private endWork() { this.state.scheduled = false; this.rt.subagents.stopRunning(); this.rt.bg.clear(); this.rt.owed.reset() }
  private release() { clearTimeout(this.idleTimer); this.rt.unanswered.clear(); this.endWork(); this.inbox?.close(); this.query = undefined; this.state.started = false }
  private finishFailure() { this.rt.steers.returnToQueue(); this.endWork(); this.endTurn(); this.release() }
  private get policyTools() { return this.options.tools ?? { name: this.rt.presenter.serverName, autoApprovedTools: [] } }
  private get idle() { return !!this.query && !this.options.ephemeral && !(this.state.running || this.rt.stop.pending || this.rt.requests.waiting || this.rt.subagents.running || this.rt.bg.running || this.state.scheduled) }
  private waitIdle() { clearTimeout(this.idleTimer); if (this.idle) this.idleTimer = setTimeout(() => { const r = this.query; if (r && this.idle) { this.release(); r.close() } }, this.rt.deps.idleMs ?? IDLE_CLOSE_MS) }
  private async reportContext(running: Query) { try { this.emit({ kind: "context", reading: await readContext(running, this.meta.total) }) } catch {} }
  private fail(error: unknown) {
    this.options.onExit?.(errorMessage(error))
    this.rt.requests.settleAll(() => ({ behavior: "deny", message: "The session failed." })); this.settleOpen(this.rt.stop.pending ? "stopped" : "failed")
    if (!this.state.lost && errorMessage(error).includes(CONVERSATION_NOT_FOUND)) this.forget()
    else if (!this.state.lost) this.emit({ kind: "item", item: errorItem(error) })
    this.finishFailure()
  }
  // Once the agent replies, a plain resume finds the new branch, and one at the rewind would drop it. This runs before the turn ends, since that can close the session, which then takes no callbacks.
  private leaveRewind() { if (this.meta.resumeAt) { this.meta.resumeAt = undefined; this.options.onResumedAt?.() } }
  // Resuming a session Claude Code cannot find fails every message, so drop it and start a new one.
  private forget() {
    if (this.state.lost) return
    this.state.lost = true; this.meta.id = this.meta.resumeAt = this.meta.total = undefined
    this.options.onSessionLost?.(); this.emit({ kind: "item", item: errorItem(conversationLost("Claude Code")) })
  }
  private takeSteer(result: Extract<SDKMessage, { type: "result" }>): "cut" | "missed" | undefined {
    if (!this.state.steering) return undefined
    this.state.steering = false
    // Claude Code can read a steer inside the running turn. Then no next turn comes for it.
    return (result.terminal_reason === "aborted_streaming" || result.terminal_reason === "aborted_tools") && !this.rt.stop.pending ? "cut" : this.rt.steers.empty ? undefined : "missed"
  }
  private moveMissedSteers() {
    const moved = this.rt.steers.values().map(({ waiting: _, steered: __, ...item }) => item)
    if (!moved.length) return
    this.rt.steers.clear(); this.emit({ kind: "items.remove", ids: moved.map((i) => i.id) }); for (const item of moved) this.rt.steers.add(item)
  }
  private askPermission: CanUseTool = (tool, input, options) => new Promise((resolve) => {
    const item = tool === ASK_USER_QUESTION ? questionItem(input, options.toolUseID) : permissionItem(tool, input, options, this.policyTools)
    const onAbort = () => { this.rt.requests.settle(request, { behavior: "deny", message: "The request was cancelled." }); this.waitIdle() }
    const request: ClaudeRequest = { item, tool, input, suggestions: options.suggestions, resolve: (r) => { options.signal.removeEventListener("abort", onAbort); resolve(r) } }
    this.rt.requests.add(request)
    if (options.signal.aborted) onAbort(); else options.signal.addEventListener("abort", onAbort, { once: true })
  })
}

async function* gated<T>(ready: Promise<void>, queue: AsyncQueue<T>): AsyncGenerator<T> { await ready; yield* queue }
function stoppedEvent(event: ThreadEvent, presenter: CometToolPresenter): ThreadEvent {
  if (event.kind !== "item") return event
  const item = event.item
  if (item.type === "result") return { ...event, item: { ...item, stopped: true } }
  if (item.type === "compaction" && item.status === "failed") return { ...event, item: { type: "compaction", id: item.id, status: "stopped" } }
  return item.type === "tool" && item.result?.isError ? { ...event, item: toolStep({ ...item, result: { ...item.result, stopped: true } }, presenter) } : event
}
const echoedUuids = (m: SDKMessage): readonly string[] => {
  const { user_message_uuids: u, user_message_uuid: one } = m as { user_message_uuids?: unknown; user_message_uuid?: unknown }
  return Array.isArray(u) ? u.filter((x): x is string => typeof x === "string") : typeof one === "string" ? [one] : []
}
const userMessage = (uuid: UUID, text: string, images: readonly ImageAttachment[]): SDKUserMessage => ({
  type: "user", parent_tool_use_id: null, uuid,
  message: { role: "user", content: images.length ? [...images.map((i) => ({ type: "image" as const, source: { type: "base64" as const, media_type: i.mediaType, data: i.data } })), ...(text ? [{ type: "text" as const, text }] : [])] : text },
})
