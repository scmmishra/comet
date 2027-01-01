import { isCompactCommand, type BackgroundTask, type ContextTokenBreakdown, type ImageAttachment, type PermissionAnswer, type RunSettings, type ThreadItem } from "@comet/protocol"
import { IDLE_CLOSE_MS, NULL_PRESENTER, type CometToolPresenter, type DriverSession, type DriverSessionConfig, type Emit, type McpEndpoint } from "../../engine/driver"
import { RequestBroker } from "../../engine/requests"
import { SteerBuffer } from "../../engine/steers"
import { Stop } from "../../engine/stopping"
import { conversationLost, errorItem, forcedStop, userItem } from "../../engine/turn-items"
import { clampPercent, makeTokenBreakdown, nonNegative } from "../../engine/usage"
import { parseJson } from "../../platform/data-files"
import { RpcError, type LateSettlement, type RequestId } from "../../platform/json-rpc"
import { firstLine } from "../../platform/text"
import { turnError, turnResult } from "./history"
import { changedPaths, leadingCommand, mayStayOpen, planStep, shellScript, skillInput, threadItems, unfinishedItems, userInput } from "./items"
import { modelName, turnModel, type ModelCatalog } from "./models"
import type { CodexConfig, CodexItem, CodexModel, CodexTurn, PlanUpdate, TokenUsage, TokenUsageBucket, TurnError } from "./protocol"
import { acceptsPrompts, asksApproval, readRequest, runPolicy, threadPolicy, type CodexRequest } from "./requests"
import { INVALID_REQUEST, RequestTimeoutError, type AppServer, type ThreadOwner, type ThreadParams } from "./server"
import { listSkills } from "./skills"
import { CodexSubagents } from "./subagents"
import { revert } from "./threads"

// Codex retries without limit while it waits for the network, and may never resume.
const RETRY_STALL_MS = 10 * 60_000, CAPACITY_RETRIES = 5
const UNUSED_COMPACT_TEXT = "Codex takes no text with /compact, so it did not use this:"
const MODEL_OUTPUT = new Set(["item/started", "item/agentMessage/delta", "turn/plan/updated"])
const THREAD_CONFIG = { mcp_optional_startup_grace_ms: 10_000, "features.concurrent_reasoning_summaries": true }

type TurnPhase = "preparing" | "starting" | "running" | "backoff"

function createTurn(message: string, text: string, images: readonly ImageAttachment[]) {
  const compacts = !images.length && isCompactCommand(text), gate = Promise.withResolvers<string | undefined>()
  let stall: ReturnType<typeof setTimeout> | undefined
  const turn = {
    message, text, images, compacts,
    // Codex records no message for a compaction, so a Stop does not drop one.
    recorded: compacts, phase: "preparing" as TurnPhase, startToken: undefined as symbol | undefined, refusesSteers: false, reportsMessages: false, attempt: 0, capacityRetries: 0,
    id: undefined as string | undefined, model: undefined as string | undefined, answer: undefined as string | undefined,
    hookStop: undefined as string | undefined, failure: undefined as string | undefined, retryError: undefined as string | undefined,
    backoff: undefined as { readonly failed: CodexTurn; readonly timer: ReturnType<typeof setTimeout> } | undefined,
    denials: new Map<string, string>(), terminals: new Set<string>(), open: new Map<string, CodexItem>(), streamingText: new Map<string, string>(), replies: new Set<string>(),
    // Codex may abandon a reply on a dropped connection and stream it again under a new id, never completing the first.
    retriedReplies: new Map<string, boolean>(), started: gate.promise,
    start(id: string) { turn.id = id; turn.phase = "running"; gate.resolve(id) },
    end() { gate.resolve(undefined); turn.progressed(); clearTimeout(turn.backoff?.timer) },
    retried(error: string, stalled: () => void) { turn.retryError = error; stall ??= setTimeout(stalled, RETRY_STALL_MS) },
    progressed() { clearTimeout(stall); stall = turn.retryError = undefined },
  }
  return turn
}

type Turn = ReturnType<typeof createTurn>
type UserItem = Extract<ThreadItem, { type: "user" }>
type Command = Extract<CodexItem, { type: "commandExecution" }>
type WaitingRequest = CodexRequest & { readonly resolve: (reply: unknown) => void; readonly rpcId: RequestId }
interface Child { readonly parent: string; readonly release: () => void; turn?: { readonly id: string; readonly terminals: Set<string> } }
interface HookRun { readonly eventName: string; readonly status: string; readonly entries: readonly { readonly kind: string; readonly text: string }[] }

export class CodexSession implements DriverSession, ThreadOwner {
  private threadId?: string; private loading?: Promise<string>; private threadModel?: string; private release?: () => void
  private models: readonly CodexModel[] = []; private loaded = false; private closed = false; private turn?: Turn; private settings: RunSettings; private announced?: string
  private readonly emit: Emit; private readonly stop: Stop; private readonly requests: RequestBroker<unknown, WaitingRequest>
  private readonly untaken: SteerBuffer; private readonly subagents: CodexSubagents; private readonly abandonedTurns = new Set<string>()
  private readonly abandonedStarts = new Set<symbol>(); private readonly inFlightStarts = new Set<symbol>(); private readonly seenStarted = new Set<string>()
  private readonly seenCompleted = new Map<string, CodexTurn>()
  private readonly children = new Map<string, Child>(); private readonly files = new Map<string, readonly string[]>()
  private readonly failedServers = new Set<string>(); private readonly commands = new Map<string, Command>(); private readonly background = new Map<string, BackgroundTask>()
  private idleTimer?: ReturnType<typeof setTimeout>; private childReleaseTimer?: ReturnType<typeof setTimeout>

  constructor(private readonly dir: string, emit: Emit, private readonly options: DriverSessionConfig, private readonly server: AppServer, private readonly catalog: ModelCatalog, private readonly presenter: CometToolPresenter = NULL_PRESENTER, private readonly idleMs = IDLE_CLOSE_MS) {
    this.emit = (event) => void (this.closed || emit(event))
    this.threadId = options.resume; this.settings = options.settings
    this.stop = new Stop(this.emit); this.requests = new RequestBroker(this.emit)
    this.untaken = new SteerBuffer(this.emit, options.onUnsent); this.subagents = new CodexSubagents(dir, this.emit, presenter)
  }

  get busy() { return this.turn !== undefined }
  get refusesSteers() { return this.turn?.refusesSteers ?? false }
  async configure(settings: RunSettings) { this.settings = settings }

  send(text: string, images: readonly ImageAttachment[] = []) { const id = crypto.randomUUID(); this.emitItem(userItem(id, text, images)); this.run(id, text, images) }
  steer(text: string, images: readonly ImageAttachment[] = []) {
    if (!this.turn) return this.send(text, images)
    const item = userItem(crypto.randomUUID(), text, images, true)
    if (this.stop.pending) return this.keepWaiting(item)
    this.untaken.add(item); void this.steerInto(this.turn, item.id)
  }
  async interrupt() {
    const turn = this.turn
    if (!turn || !this.stop.begin()) return
    if (turn.backoff) { const { failed, timer } = turn.backoff; clearTimeout(timer); turn.backoff = undefined; return this.finishTurn(turn, failed) }
    const turnId = await turn.started, threadId = this.threadId
    if (turnId === undefined || this.turn !== turn || !threadId) return
    const [interruptError] = await Promise.all([
      this.server.request("turn/interrupt", { threadId, turnId }).then(() => undefined, (error: unknown) => error),
      ...this.stopAgents(),
    ])
    const terminals = [...[...turn.terminals].map((p) => [threadId, p] as const), ...[...this.children].flatMap(([id, c]) => [...(c.turn?.terminals ?? [])].map((p) => [id, p] as const))]
    if (terminals.length) {
      await Promise.all(terminals.map(([id, processId]) => this.terminate(id, processId).catch(() => undefined)))
      const ids = [...this.commands].flatMap(([id, cmd]) => (cmd.processId && turn.terminals.has(cmd.processId) ? [id] : []))
      if (ids.length) await this.settleExited(threadId, ids, "interrupted")
    }
    if (interruptError !== undefined) throw interruptError
  }
  forceStop(): boolean {
    if (!this.stop.pending) return false
    if (this.turn) this.abandon(this.turn)
    this.dismissRequests(); this.subagents.stopRunning()
    const turnCommands = [...this.commands].filter(([, c]) => !c.processId || this.turn?.terminals.has(c.processId)).map(([id]) => id)
    if (turnCommands.length) this.settleCommands(turnCommands, "interrupted")
    this.settleOpen("interrupted"); this.emitItem(forcedStop(this.turn?.message)); this.untaken.returnToQueue(); this.endTurn()
    return true
  }
  async stopTasks(ids: readonly string[]) {
    const threadId = this.threadId
    if (!threadId) return
    await Promise.all(this.stopAgents(ids))
    const ended = await Promise.all(ids.flatMap((id) => { const p = this.commands.get(id)?.processId; return p ? [this.terminate(threadId, p).then(() => [id], () => [])] : [] }))
    this.settleCommands(ended.flat(), "interrupted")
  }
  async rewind(message: string) {
    if (!this.threadId) throw new Error("The thread has not started yet.")
    this.clearIdle()
    try {
      return await revert(this.server, this.threadId, message, async () => this.load((this.models = await this.catalog.get()), await this.readConfig()))
    } finally {
      if (this.closed && this.loaded) this.leave(undefined)
      else this.waitIdle()
    }
  }
  answerPermission(requestId: string, answer: PermissionAnswer) {
    this.requests.answerPermission(requestId, answer, (r, a) => (asksApproval(r) ? r.reply(a) : undefined), (r) => { if (answer === "cancel" && asksApproval(r) && r.interruptsOnCancel) void this.interrupt().catch(() => undefined) })
    this.waitIdle()
  }
  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined) {
    this.requests.answerQuestion(requestId, answers, (r, a) => (!asksApproval(r) ? r.reply(a) : undefined))
    this.waitIdle()
  }
  close() {
    this.clearIdle()
    this.untaken.returnToQueue(); this.dismissRequests(); this.stop.clear(); this.closed = true
    if (this.inFlightStarts.size === 0 && (!this.turn || this.turn.phase === "running" || this.turn.phase === "backoff")) this.leave(this.turn)
  }

  notify(method: string, params: ThreadParams) {
    if (params.threadId !== this.threadId) return this.notifyChild(method, params)
    if (MODEL_OUTPUT.has(method)) this.turn?.progressed()
    switch (method) {
      case "turn/started": return this.started((params.turn as CodexTurn).id)
      case "model/rerouted": { const m = String(params.toModel); if (this.turn) this.turn.model = m; return this.announce(m) }
      case "item/started": case "item/completed": return this.item(params.item as CodexItem, method === "item/completed", typeof params.turnId === "string" ? params.turnId : undefined)
      case "item/agentMessage/delta": { const id = String(params.itemId), delta = String(params.delta); if (this.turn) this.turn.streamingText.set(id, (this.turn.streamingText.get(id) ?? "") + delta); return this.emit({ kind: "text.delta", id, delta }) }
      case "turn/plan/updated": return this.emitItem(planStep(params as ThreadParams & PlanUpdate))
      case "thread/tokenUsage/updated": return this.context(params.tokenUsage as TokenUsage)
      case "error": return this.retry(params as ThreadParams & { error: TurnError; willRetry: boolean })
      case "serverRequest/resolved": return this.settled(params.requestId as RequestId)
      case "mcpServer/startupStatus/updated": return this.serverStatus(params as ThreadParams & { name: string; status: string; error: string | null })
      case "hook/completed": return this.hookCompleted(params as ThreadParams & { turnId: string | null; run: HookRun })
      case "item/autoApprovalReview/completed": {
        const { targetItemId, review } = params as ThreadParams & { targetItemId?: string | null; review: { status: string; rationale?: string | null } }
        if (review.status === "denied" && targetItemId && review.rationale?.trim()) this.turn?.denials.set(targetItemId, `Auto-review denied this command: ${review.rationale.trim()}`)
        return
      }
      case "turn/completed": return this.complete(params.turn as CodexTurn)
    }
  }
  request(method: string, params: ThreadParams, rpcId: RequestId): Promise<unknown> | undefined {
    const asked = readRequest(method, params, this.dir, rpcId, (id) => this.files.get(id), acceptsPrompts(this.settings.permissionMode), this.options.tools)
    if (!asked) return undefined
    if ("answer" in asked) return Promise.resolve(asked.answer)
    return this.closed ? Promise.resolve(asked.dismissed) : this.requests.hold(() => ({ ...asked, rpcId }))
  }
  lost(error: Error) {
    this.clearIdle(); this.clearChildRelease()
    this.loading = this.release = undefined; this.loaded = false; this.children.clear()
    this.abandonedTurns.clear(); this.abandonedStarts.clear(); this.seenStarted.clear(); this.seenCompleted.clear(); this.inFlightStarts.clear()
    this.options.onExit?.(error.message)
    const hadSubagents = this.subagents.running
    this.subagents.stopRunning(); this.settleCommands([...this.commands.keys()], "failed")
    if (this.turn) return this.fail(error)
    if (hadSubagents) this.emitItem(errorItem(new Error("Codex exited while its subagents were still running.")))
    this.dismissRequests()
  }

  private emitItem = (item: ThreadItem) => this.emit({ kind: "item", item })
  private warn = (id: string, text: string, extra?: { stopsTurn?: true }) => this.emitItem({ type: "notice", id, text, warning: true, ...extra })
  private emitBg = () => this.emit({ kind: "background", tasks: [...this.background.values()] })
  private interruptTurn = (threadId: string, turnId: string) => this.server.request("turn/interrupt", { threadId, turnId }).catch(() => undefined)
  private terminate = (threadId: string, processId: string) => this.server.request("thread/backgroundTerminals/terminate", { threadId, processId })
  private readConfig = () => this.server.request<{ config: CodexConfig }>("config/read", { cwd: this.dir, includeLayers: false }, { owner: this }).then((r) => r.config, () => undefined)
  private liveTerminals = async (threadId: string) => new Set((await this.server.paginate<{ processId: string }>("thread/backgroundTerminals/list", { threadId })).map((t) => t.processId))
  private get idle() { return !this.closed && this.loaded && !this.turn && !this.loading && this.commands.size === 0 && this.background.size === 0 && !this.requests.waiting && !this.subagents.running && [...this.children.values()].every((c) => !c.turn) }
  private clearIdle() { if (this.idleTimer !== undefined) clearTimeout(this.idleTimer); this.idleTimer = undefined }
  private clearChildRelease() { if (this.childReleaseTimer !== undefined) clearTimeout(this.childReleaseTimer); this.childReleaseTimer = undefined }
  private waitIdle() {
    this.clearIdle()
    if (!this.idle) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.idle) this.closeIdle()
    }, this.idleMs)
    this.idleTimer.unref?.()
  }
  private closeIdle() {
    this.clearIdle()
    if (!this.loaded) return
    if (this.threadId) void this.server.unsubscribe(this.threadId, { keepAlive: false })
    this.loaded = false; this.release?.(); this.release = undefined
    for (const id of this.children.keys()) void this.letGo(id, false)
  }
  private scheduleChildRelease() {
    if (this.childReleaseTimer !== undefined || !this.closed || this.children.size === 0) return
    this.childReleaseTimer = setTimeout(() => {
      this.childReleaseTimer = undefined
      if (!this.closed) return
      for (const [id, child] of [...this.children]) {
        this.children.delete(id)
        child.release()
        void this.server.unsubscribe(id, { keepAlive: false })
      }
    }, this.idleMs)
    this.childReleaseTimer.unref?.()
  }
  private clearTurn() { this.stop.clear(); this.turn?.end(); this.turn = undefined }
  private endTurn() { this.clearTurn(); this.emit({ kind: "status", busy: false }); this.waitIdle() }
  private dismissRequests() { this.requests.settleAll((r) => r.dismissed) }
  private stopTurn(turn: Turn) { if (turn.id && this.threadId) void this.interruptTurn(this.threadId, turn.id) }
  private stopAgents = (ids?: readonly string[]) => [...this.children].flatMap(([id, c]) => (c.turn && (!ids || ids.includes(id)) ? [this.interruptTurn(id, c.turn.id)] : []))
  private keepWaiting(item: UserItem) { if (this.untaken.has(item.id)) this.untaken.setWaiting(item.id); else this.untaken.add({ ...item, waiting: true }) }
  private settled(rpcId: RequestId) { const req = this.requests.find((r) => r.rpcId === rpcId); if (req) { this.requests.settle(req, req.dismissed); this.waitIdle() } }
  private announce(model: string) { const name = modelName(this.models, model); if (name && name !== this.announced) { this.announced = name; this.emit({ kind: "init", model: name }) } }
  private load = (models: readonly CodexModel[], config: CodexConfig | undefined) => {
    if (this.loaded && this.threadId) return Promise.resolve(this.threadId)
    return (this.loading ??= this.open(models, config).finally(() => { this.loading = undefined; this.waitIdle() }))
  }
  private leaveBackground(ids: readonly string[]) { if (ids.filter((id) => this.background.delete(id)).length) { this.emitBg(); this.waitIdle() } }
  private fail(error: unknown) { this.dismissRequests(); this.settleOpen("failed"); this.emitItem(errorItem(error)); this.untaken.returnToQueue(); this.endTurn() }
  private begin = (turn: Turn, input: readonly object[] | Promise<readonly object[]>, message?: string) => void this.startTurn(turn, input, message).catch((e) => { if (this.closed) this.leave(turn); else if (this.turn === turn) this.fail(e) })
  private rememberAbandoned(id: string) {
    this.abandonedTurns.add(id)
    if (this.abandonedTurns.size > 64) this.abandonedTurns.delete(this.abandonedTurns.values().next().value!)
  }
  private rememberSeenStarted(id: string) {
    this.seenStarted.add(id)
    if (this.seenStarted.size > 64) this.seenStarted.delete(this.seenStarted.values().next().value!)
  }
  private rememberSeenCompleted(ended: CodexTurn) {
    this.seenCompleted.set(ended.id, ended)
    if (this.seenCompleted.size > 64) this.seenCompleted.delete(this.seenCompleted.keys().next().value!)
  }
  private adoptCompaction(turn: Turn, turnId: string) {
    if (this.turn !== turn || !turn.compacts || turn.phase !== "starting" || turn.id !== undefined || this.abandonedTurns.has(turnId)) return
    turn.id = turnId
    const earlyCompleted = this.seenCompleted.get(turnId)
    if (earlyCompleted) this.seenCompleted.delete(turnId)
    this.seenStarted.delete(turnId)
    this.started(turnId)
    if (earlyCompleted && this.turn === turn) this.finishTurn(turn, earlyCompleted)
  }
  private resumeCompaction() {
    if (this.abandonedStarts.size > 0 || !this.turn?.compacts || this.turn.phase !== "starting" || this.turn.id !== undefined) return
    const id = [...this.seenCompleted.keys(), ...this.seenStarted].find((cand) => !this.abandonedTurns.has(cand))
    if (id) this.adoptCompaction(this.turn, id)
  }
  private matchTurn(turnId: string, forStart = false): Turn | undefined {
    const turn = this.turn
    if (!turn || (turn.phase !== "starting" && turn.phase !== "running") || this.abandonedTurns.has(turnId)) return undefined
    if (turn.phase === "running") return turn.id === turnId ? turn : undefined
    if (forStart) return this.abandonedStarts.size > 0 ? (turn.id === turnId ? turn : undefined) : turn
    if (turn.id !== undefined) return turn.id === turnId ? turn : undefined
    return this.abandonedStarts.size === 0 ? turn : undefined
  }
  private abandon(turn: Turn) {
    if (turn.id) this.rememberAbandoned(turn.id)
    else if (turn.startToken) this.abandonedStarts.add(turn.startToken)
  }
  private started(turnId: string) {
    const t = this.matchTurn(turnId, true)
    if (!t) {
      if (this.abandonedStarts.size > 0 && !this.abandonedTurns.has(turnId)) this.rememberSeenStarted(turnId)
      return
    }
    t.start(turnId); if (this.closed) return this.leave(t); if (t.model) this.announce(t.model)
  }
  private leave(turn: Turn | undefined) {
    this.clearIdle()
    turn?.end(); if (turn) this.stopTurn(turn)
    for (const p of this.stopAgents()) void p
    if (this.threadId) {
      const ownTerminals = new Set(turn?.terminals)
      for (const cmd of this.commands.values()) if (cmd.processId) ownTerminals.add(cmd.processId)
      for (const p of ownTerminals) void this.terminate(this.threadId, p).catch(() => undefined)
    }
    turn?.terminals.clear()
    this.commands.clear()
    this.background.clear()
    for (const [id, c] of this.children) {
      if (c.turn?.terminals.size) {
        for (const p of c.turn.terminals) void this.terminate(id, p).catch(() => undefined)
        c.turn.terminals.clear()
      }
    }
    if (this.loaded && this.threadId) void this.server.unsubscribe(this.threadId)
    this.loaded = false; this.release?.(); this.release = undefined
    for (const id of this.children.keys()) void this.letGo(id)
    if (this.closed && this.children.size > 0) this.scheduleChildRelease()
  }
  private run(message: string, text: string, images: readonly ImageAttachment[]) {
    this.clearIdle()
    const turn = (this.turn = createTurn(message, text, images))
    this.emit({ kind: "status", busy: true })
    // The thread drops the command's row once the compaction shows, so the note keeps the text.
    const unused = turn.compacts && text.replace(/^\s*\S+/, "").trim()
    if (unused) this.warn(`${message}:compact`, `${UNUSED_COMPACT_TEXT}\n${unused}`)
    this.begin(turn, this.inputFor(text, images), message)
    return turn
  }
  private async inputFor(text: string, images: readonly ImageAttachment[]): Promise<object[]> {
    const name = leadingCommand(text), skill = name ? (await listSkills(this.server, this.dir).catch(() => [])).find((s) => s.name === name) : undefined
    return [...(skill ? [skillInput(skill)] : []), ...userInput(text, images)]
  }
  private async startTurn(turn: Turn, input: readonly object[] | Promise<readonly object[]>, message: string | undefined) {
    const [config, models] = await Promise.all([this.readConfig(), this.catalog.get()])
    this.models = models
    if (this.closed) return this.leave(turn)
    if (this.turn !== turn) return
    const threadId = await this.load(models, config)
    if (this.closed) return this.leave(turn)
    if (this.turn !== turn) return
    if (turn.compacts) {
      turn.phase = "starting"
      // Codex takes no model with a compaction, and runs it on the one the thread has.
      turn.model = this.threadModel
      // Ids buffered before this request belong to earlier turns. resumeCompaction must not adopt one.
      this.seenStarted.clear(); this.seenCompleted.clear()
      const compacted = await this.server.request<{ turn?: { id?: string } } | undefined>("thread/compact/start", { threadId })
      if (this.closed) return this.leave(turn)
      if (this.turn !== turn) return
      if (compacted?.turn?.id && turn.id === undefined) this.adoptCompaction(turn, compacted.turn.id)
      return
    }
    const chosen = turnModel(models, this.settings, config), model = chosen.model ?? this.threadModel
    turn.model = model
    const sent = await input
    if (this.closed) return this.leave(turn)
    if (this.turn !== turn) return
    turn.phase = "starting"
    const startToken = Symbol()
    turn.startToken = startToken
    this.inFlightStarts.add(startToken)
    let handedToLate = false
    let started: CodexTurn
    try {
      ;({ turn: started } = await this.server.request<{ turn: CodexTurn }>("turn/start", {
        threadId, ...(message ? { clientUserMessageId: message } : {}), input: sent, summary: config?.model_reasoning_summary ?? "auto",
        ...runPolicy(this.settings.permissionMode), ...chosen, ...(this.options.outputSchema ? { outputSchema: this.options.outputSchema } : {}),
      }, {
        owner: this,
        onLate: (settlement) => {
          this.abandonedStarts.delete(startToken)
          if (!settlement.ok || !settlement.result.turn?.id) { this.resumeCompaction(); return }
          const lateId = settlement.result.turn.id
          this.seenStarted.delete(lateId)
          this.seenCompleted.delete(lateId)
          this.rememberAbandoned(lateId)
          this.resumeCompaction()
          void this.interruptTurn(threadId, lateId)
          if (this.closed && this.loaded && !this.server.isOwned(threadId)) void this.server.unsubscribe(threadId)
        },
      }))
    } catch (error) {
      if (error instanceof RequestTimeoutError) { this.abandonedStarts.add(startToken); handedToLate = true }
      else { this.abandonedStarts.delete(startToken); if (this.turn !== turn) this.resumeCompaction() }
      throw error
    } finally {
      this.inFlightStarts.delete(startToken)
      if (!handedToLate) this.abandonedStarts.delete(startToken)
      turn.startToken = undefined
    }
    this.threadModel = model
    turn.id ??= started.id
    const earlyCompleted = this.seenCompleted.get(started.id)
    if (earlyCompleted) this.seenCompleted.delete(started.id)
    // `turn/started` may advance `turn.phase` to `"running"` while awaiting `turn/start`.
    if (this.closed) { if ((turn.phase as TurnPhase) === "running" || this.turn !== turn || earlyCompleted) return this.leave(turn); this.stopTurn(turn); return }
    if (this.turn !== turn) { this.rememberAbandoned(started.id); this.seenStarted.delete(started.id); this.seenCompleted.delete(started.id); this.stopTurn(turn); this.resumeCompaction(); return }
    const seenStart = this.seenStarted.delete(started.id)
    if (started.startedAt !== null || seenStart || earlyCompleted) this.started(started.id)
    if (earlyCompleted && this.turn === turn) this.finishTurn(turn, earlyCompleted)
  }
  private async steerInto(turn: Turn, id: string) {
    const turnId = await turn.started, item = this.untaken.get(id)
    if (this.closed || !item) return
    if (this.turn === turn && this.stop.pending) return this.keepWaiting(item)
    try {
      if (turnId === undefined || !this.threadId) throw new Error("The turn ended before the message joined it.")
      await this.server.request("turn/steer", { threadId: this.threadId, expectedTurnId: turnId, clientUserMessageId: id, input: await this.inputFor(item.text, item.images ?? []) })
      if (!turn.reportsMessages) this.untaken.take(id, false); else this.untaken.markAccepted(id)
    } catch {
      if (this.closed || !this.untaken.has(id)) return
      if (!this.turn) return this.startWith([item])
      if (this.turn !== turn) return void this.steerInto(this.turn, id)
      if (this.stop.pending) return this.keepWaiting(item)
      turn.refusesSteers = true; this.untaken.returnToQueue((e) => e.id === id)
    }
  }
  private startWith(items: readonly UserItem[]) {
    this.emit({ kind: "items.remove", ids: items.map((i) => i.id) })
    const [first, ...rest] = items.map(({ waiting: _, steered: _s, ...item }): UserItem => item)
    if (!first) return
    for (const item of items) this.untaken.take(item.id, false)
    this.emitItem(first)
    const turn = this.run(first.id, first.text, first.images ?? [])
    for (const item of rest) { this.untaken.add({ ...item, steered: true }); void this.steerInto(turn, item.id) }
  }
  private async open(models: readonly CodexModel[], config: CodexConfig | undefined): Promise<string> {
    const { model } = turnModel(models, this.settings, config), tools = this.options.tools, resume = this.threadId
    const params = {
      cwd: this.dir, ...threadPolicy(this.settings.permissionMode), ...(model ? { model } : {}),
      config: { ...THREAD_CONFIG, ...suppressedMcpServers(config, tools?.name ?? this.presenter.serverName), ...(tools ? toolServer(tools) : {}) },
      ...(tools ? { developerInstructions: [config?.developer_instructions?.trim(), tools.instructions].filter(Boolean).join("\n\n") } : {}),
    }
    const openOpts = {
      owner: this,
      onLate: (r: LateSettlement<{ thread: { id: string }; model: string }>) => {
        if (r.ok && r.result.thread?.id && !this.server.isOwned(r.result.thread.id)) void this.server.unsubscribe(r.result.thread.id)
      },
    }
    const req = resume
      ? this.server.reopen<{ thread: { id: string }; model: string }>("thread/resume", { threadId: resume, ...params, excludeTurns: true }, openOpts)
      : this.server.request<{ thread: { id: string }; model: string }>("thread/start", { ...params, ...(this.options.ephemeral ? { ephemeral: true } : {}) }, openOpts)
    const res = await req.catch((error) => {
      if (resume && threadGone(error, resume)) { this.threadId = undefined; if (!this.closed) this.options.onSessionLost?.(); throw conversationLost("Codex") }
      throw error
    })
    this.threadModel = res.model; this.loaded = true; this.threadId = res.thread.id
    if (this.closed) return res.thread.id
    this.release = this.server.own(res.thread.id, this)
    if (res.thread.id !== resume) this.options.onSessionId(res.thread.id)
    return res.thread.id
  }

  private item(item: CodexItem, done: boolean, turnId?: string) {
    const wasRunning = this.subagents.running
    if (this.threadId) this.claimAgents(item, this.threadId)
    this.subagents.item(item)
    if (wasRunning && !this.subagents.running) this.waitIdle()
    const turn = this.turn
    if (item.type === "contextCompaction" && turnId && turn?.compacts && turn.phase === "starting" && turn.id === undefined && !this.abandonedTurns.has(turnId)) {
      turn.id = turnId
      this.seenStarted.delete(turnId)
      this.started(turnId)
    }
    if (item.type === "userMessage") {
      if (turn && (item.clientId === null || item.clientId === turn.message)) turn.recorded = true
      if (item.clientId) { if (turn?.message === item.clientId) turn.reportsMessages = true; this.untaken.take(item.clientId, false) }
    } else if (item.type === "fileChange") this.files.set(item.id, changedPaths(this.dir, item.changes))
    else if (item.type === "commandExecution") {
      if (done) { this.commands.delete(item.id); this.leaveBackground([item.id]); this.waitIdle() } else this.commands.set(item.id, item)
      if (item.processId) { if (done) turn?.terminals.delete(item.processId); else turn?.terminals.add(item.processId) }
    } else if (item.type === "agentMessage" && turn) {
      if (done) turn.streamingText.delete(item.id); else turn.streamingText.set(item.id, item.text)
      if (item.phase !== "commentary") {
        if (!done) turn.replies.add(item.id)
        else { turn.replies.delete(item.id); turn.retriedReplies.delete(item.id); if (item.text.trim()) { for (const id of turn.retriedReplies.keys()) turn.retriedReplies.set(id, true); turn.answer = item.text } }
      }
    }
    if (mayStayOpen(item)) { if (done) turn?.open.delete(item.id); else turn?.open.set(item.id, item) }
    const denial = item.type === "commandExecution" && item.status === "declined" ? turn?.denials.get(item.id) : undefined
    for (const found of threadItems(this.dir, denial && item.type === "commandExecution" ? { ...item, aggregatedOutput: denial } : item, done, done ? Date.now() : undefined, this.presenter)) this.emitItem(found)
    if (done && item.type === "contextCompaction") this.emit({ kind: "context", reading: null })
    if (item.type === "contextCompaction" && turnId && this.turn === turn && turn?.id === turnId) {
      const early = this.seenCompleted.get(turnId)
      if (early) { this.seenCompleted.delete(turnId); this.finishTurn(turn, early) }
    }
  }
  private notifyChild(method: string, params: ThreadParams) {
    const { threadId } = params
    if (threadId === undefined) return
    const child = this.children.get(threadId), found = params.item as CodexItem | undefined, wasRunning = this.subagents.running
    if (child && method === "turn/started") child.turn = { id: (params.turn as CodexTurn).id, terminals: new Set() }
    if (child && method === "turn/completed" && child.turn?.id === (params.turn as CodexTurn).id) child.turn = undefined
    if (child?.turn && found?.type === "commandExecution" && found.processId) { if (method === "item/started") child.turn.terminals.add(found.processId); else if (method === "item/completed") child.turn.terminals.delete(found.processId) }
    if (method === "item/started" || method === "item/completed") { this.claimAgents(found!, threadId); this.subagents.item(found!) }
    this.subagents.notify(threadId, method, params)
    if (!this.closed && ((wasRunning && !this.subagents.running) || (child && method === "turn/completed"))) this.waitIdle()
    if (method === "serverRequest/resolved") this.settled(params.requestId as RequestId)
    if ((this.closed || !this.loaded) && (method === "turn/completed" || (method === "item/completed" && found?.type === "commandExecution"))) void this.letGo(threadId)
  }
  private claimAgents(item: CodexItem, parent: string) {
    const ids = item.type === "collabAgentToolCall" ? item.receiverThreadIds : item.type === "subAgentActivity" ? [item.agentThreadId] : []
    for (const id of ids) if (!this.children.has(id)) { this.children.set(id, { parent, release: this.server.own(id, this) }); if (this.closed) { void this.letGo(id); this.scheduleChildRelease() } }
  }
  private async letGo(id: string, keepAlive = true) {
    const hasKids = () => [...this.children.values()].some((c) => c.parent === id)
    if (hasKids()) return
    const idle = await this.server.request<{ thread: { status: { type: string } } }>("thread/read", { threadId: id, includeTurns: false }, { keepAlive })
      .then(async ({ thread }) => thread.status.type !== "active" && (await this.liveTerminals(id)).size === 0)
      .catch(() => true)
    const child = this.children.get(id)
    if (!idle || !child || hasKids()) return
    this.children.delete(id); if (this.children.size === 0) this.clearChildRelease(); child.release(); void this.server.unsubscribe(id, { keepAlive })
    if (this.children.has(child.parent)) void this.letGo(child.parent, keepAlive)
  }

  private context(usage: TokenUsage) {
    const maxTokens = usage.modelContextWindow
    if (!maxTokens) return
    const tokens = usage.last.totalTokens, last = tokenBreakdown(usage.last), total = tokenBreakdown(usage.total)
    const model = this.announced ?? (this.threadModel && modelName(this.models, this.threadModel))
    this.emit({ kind: "context", reading: { percent: clampPercent((tokens / maxTokens) * 100), tokens, maxTokens, ...(model ? { model } : {}), ...(last ? { last } : {}), ...(total ? { total } : {}) } })
  }
  // A retry without "2/5" in its text has no limit: Codex drops the count while it waits for the network.
  private retry({ error, willRetry }: { error: TurnError; willRetry: boolean }) {
    const turn = this.turn
    if (!turn) return
    if (!willRetry) return void (turn.failure = errorCode(error))
    const progress = /\b(\d+)\s*\/\s*(\d+)\b/.exec(error.message)
    turn.attempt = progress ? Number(progress[1]) : turn.attempt + 1
    for (const id of turn.replies) if (!turn.retriedReplies.has(id)) turn.retriedReplies.set(id, false)
    turn.retried(error.message, () => {
      if (this.turn !== turn || this.stop.pending) return
      this.abandon(turn); this.stopTurn(turn); this.fail(new Error(`Codex did not recover from a failed request in ${RETRY_STALL_MS / 60_000} minutes, so the turn was stopped. Codex said: ${turn.retryError}`))
    })
    this.emit({ kind: "retry", attempt: turn.attempt, ...(progress ? { maxRetries: Number(progress[2]) } : {}), delayMs: 0, error: error.message })
  }
  private complete(ended: CodexTurn) {
    if (this.abandonedTurns.delete(ended.id)) {
      this.seenStarted.delete(ended.id)
      this.seenCompleted.delete(ended.id)
      return
    }
    const turn = this.matchTurn(ended.id)
    if (!turn) {
      if (this.turn?.compacts && this.turn.phase === "starting" && this.turn.id === undefined && ended.items.some((i) => i.type === "contextCompaction")) {
        this.turn.id = ended.id
        this.seenStarted.delete(ended.id)
        this.started(ended.id)
        if (this.turn?.id === ended.id) this.finishTurn(this.turn, ended)
        return
      }
      if (this.abandonedStarts.size > 0) this.rememberSeenCompleted(ended)
      return
    }
    this.finishTurn(turn, ended)
  }
  private finishTurn(turn: Turn, ended: CodexTurn) {
    if (this.closed) return this.leave(turn)
    this.dismissRequests(); this.settleOpen(ended.status)
    if (this.goesOnAtCapacity(turn, ended)) return
    if (ended.status === "completed") {
      const abandoned = [...turn.retriedReplies].flatMap(([id, replaced]) => (replaced && !ended.items.some((f) => f.id === id) ? [id] : []))
      if (abandoned.length) this.emit({ kind: "items.remove", ids: abandoned })
    }
    if (turn.hookStop) turn.answer !== undefined ? this.warn(`hook-stop:${ended.id}`, turn.hookStop, { stopsTurn: true }) : this.emitItem({ type: "error", id: `hook-stop:${ended.id}`, message: turn.hookStop })
    if (ended.status === "failed") this.emitItem(turnError(ended))
    const result = turnResult(ended, turn.message, this.stop.pending), output = this.options.outputSchema && ended.status === "completed" ? parseJson(turn.answer) : undefined
    this.emitItem(output === undefined ? result : { ...result, output })
    const trailing = this.untaken.values().filter((i) => i.waiting || this.untaken.isAccepted(i.id))
    const unread = [...(droppedFirst(turn, ended) ? [userItem(turn.message, turn.text, turn.images)] : []), ...trailing], goesOn = unread.some((i) => i.waiting)
    if (!goesOn && unread.length) {
      for (const i of trailing) this.untaken.take(i.id, false)
      this.emit({ kind: "items.remove", ids: unread.map((i) => i.id) })
      this.options.onUnsent?.(unread.map(({ id, text, images }) => ({ id, text, ...(images?.length ? { images } : {}) })))
    }
    this.clearTurn()
    if (goesOn) this.startWith(unread); else { this.emit({ kind: "status", busy: false }); this.waitIdle() }
    if (this.commands.size && this.threadId) void this.settleExited(this.threadId, [...this.commands.keys()], ended.status)
  }
  private goesOnAtCapacity(turn: Turn, ended: CodexTurn): boolean {
    if (ended.status !== "failed" || this.stop.pending || turn.compacts || turn.capacityRetries >= CAPACITY_RETRIES || (errorCode(ended.error) ?? turn.failure) !== "serverOverloaded") return false
    this.untaken.returnToQueue((i) => this.untaken.isAccepted(i.id)); turn.end()
    const next = (this.turn = createTurn(turn.message, turn.text, turn.images))
    next.phase = "backoff"; next.capacityRetries = turn.capacityRetries + 1; next.recorded = true; next.reportsMessages = turn.reportsMessages
    const delayMs = Math.min(2_000 * 2 ** (next.capacityRetries - 1), 30_000)
    next.backoff = { failed: ended, timer: setTimeout(() => { next.backoff = undefined; next.phase = "preparing"; this.begin(next, []) }, delayMs) }
    this.emit({ kind: "retry", attempt: next.capacityRetries, maxRetries: CAPACITY_RETRIES, delayMs, error: turnError(ended).message })
    return true
  }

  private async settleExited(threadId: string, ids: readonly string[], status: CodexTurn["status"]) {
    const live = await this.liveTerminals(threadId).catch(() => undefined)
    if (!live) return
    const claimed = new Set([...this.commands.values()].flatMap((c) => (c.processId ? [c.processId] : []))), unclaimed = [...live].some((p) => !claimed.has(p))
    this.settleCommands(ids.filter((id) => { const p = this.commands.get(id)?.processId; return p ? !live.has(p) : !unclaimed }), status)
    let added = false
    for (const id of ids) { const c = this.commands.get(id); if (c?.processId && !this.background.has(id)) { this.background.set(id, { id, label: firstLine(shellScript(c.command)), startedAt: Date.now() }); added = true } }
    if (added) this.emitBg()
  }
  private settleCommands(ids: readonly string[], status: CodexTurn["status"]) {
    let removed = false
    for (const id of ids) { const c = this.commands.get(id); if (c) { this.commands.delete(id); removed = true; for (const item of unfinishedItems(this.dir, c, status)) this.emitItem(item) } }
    this.leaveBackground(ids)
    if (removed) this.waitIdle()
  }
  private serverStatus({ name, status, error }: { name: string; status: string; error: string | null }) {
    if (status === "ready") return void this.failedServers.delete(name)
    if (status === "failed" && !this.failedServers.has(name)) { this.failedServers.add(name); this.warn(`mcp-failed:${crypto.randomUUID()}`, error?.trim() ? `MCP server ${name} did not start.\n${error.trim()}` : `MCP server ${name} did not start.`) }
  }
  private hookCompleted({ turnId, run }: { turnId: string | null; run: HookRun }) {
    const turn = this.turn
    if (!turn || turnId === null || turn.id !== turnId) return
    const entries = (kind: string) => run.entries.flatMap((e) => (e.kind === kind && e.text.trim() ? [e.text.trim()] : [])).join("\n")
    const warning = entries("warning")
    if (warning) this.warn(`hook-warning:${crypto.randomUUID()}`, `The ${run.eventName} hook warned.\n${warning}`)
    if (run.status !== "stopped") return
    const reason = entries("stop"), text = reason ? `The ${run.eventName} hook stopped the turn.\n${reason}` : `The ${run.eventName} hook stopped the turn.`
    turn.hookStop = turn.hookStop ? `${turn.hookStop}\n${text}` : text
  }
  private settleOpen(status: CodexTurn["status"]) {
    for (const open of this.turn?.open.values() ?? []) for (const item of unfinishedItems(this.dir, open, status, this.presenter)) this.emitItem(item)
    this.turn?.open.clear()
    if (!this.turn?.streamingText.size) return
    const at = Date.now(), reason = this.stop.pending || status === "interrupted" ? "stopped" : status === "failed" ? "failed" : undefined
    for (const [id, text] of this.turn.streamingText) if (!this.turn.retriedReplies.get(id)) this.emitItem({ type: "text", id, text, done: true, ...(text.trim() ? { interrupted: true, ...(reason ? { interruptedReason: reason } : {}) } : {}), at })
    this.turn.streamingText.clear()
  }
}

// Match Codex's exact words only, since a match drops the thread.
const threadGone = (error: unknown, id: string) => error instanceof RpcError && error.code === INVALID_REQUEST && error.reason === `no rollout found for thread id ${id}`
// Codex may answer `turn/start`, then drop the first message if a Stop ends the turn before it records it.
const droppedFirst = (turn: Turn, ended: CodexTurn) => ended.status === "interrupted" && !turn.recorded && !ended.items.some((i) => i.type === "userMessage")
const errorCode = (error: TurnError | null | undefined) => (typeof error?.codexErrorInfo === "string" ? error.codexErrorInfo : error?.codexErrorInfo ? Object.keys(error.codexErrorInfo)[0] : undefined)
const suppressedMcpServers = (config: CodexConfig | undefined, serverName: string) =>
  Object.fromEntries(Object.keys(config?.mcp_servers ?? {}).filter((n) => n !== serverName && !n.includes(".")).map((n) => [`mcp_servers.${n}.enabled`, false]))
const toolServer = (tools: McpEndpoint) => ({ [`mcp_servers.${tools.name}`]: { url: tools.url, http_headers: { Authorization: tools.authorization }, tool_timeout_sec: tools.timeoutMs / 1000, omit_tools_from: ["code_mode", "deferred"] } })
// Codex reports `inputTokens` inclusive of `cachedInputTokens`.
const tokenBreakdown = (b?: TokenUsageBucket): ContextTokenBreakdown | undefined =>
  !b || (typeof b.inputTokens !== "number" && typeof b.outputTokens !== "number") ? undefined : makeTokenBreakdown({ inputTokens: nonNegative(b.inputTokens), cachedInputTokens: nonNegative(b.cachedInputTokens), outputTokens: nonNegative(b.outputTokens), reasoningTokens: nonNegative(b.reasoningOutputTokens) })
