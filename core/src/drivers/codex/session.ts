import { isCompactCommand, type BackgroundTask, type ContextTokenBreakdown, type ImageAttachment, type PermissionAnswer, type RunSettings, type ThreadItem } from "@comet/protocol"
import { firstLine } from "../../platform/text"
import { NULL_PRESENTER, type DriverSession, type CometToolPresenter, type Emit, type McpEndpoint, type DriverSessionConfig } from "../../engine/driver"
import { RpcError, type RequestId } from "../../platform/json-rpc"
import { RequestBroker } from "../../engine/requests"
import { SteerBuffer } from "../../engine/steers"
import { Stop } from "../../engine/stopping"
import { conversationLost, errorItem, forcedStop, userItem } from "../../engine/turn-items"
import { turnError, turnResult } from "./history"
import { leadingCommand, skillInput, userInput } from "./input"
import { changedPaths, mayStayOpen, planStep, threadItems, unfinishedItems } from "./items"
import { modelName, turnModel, type ModelCatalog } from "./models"
import { acceptsPrompts, runPolicy, threadPolicy } from "./permissions"
import { listSkills } from "./skills"
import type { BackgroundTerminals, CodexConfig, CodexConfigRead, CodexItem, CodexModel, AutoReview, CodexTurn, HookCompleted, HookEntry, McpStartup, PlanUpdate, ReasoningSummary, ThreadStatus, TokenUsage, TokenUsageBucket, TurnError } from "./protocol"
import { asksApproval, readRequest, type CodexRequest } from "./requests"
import { INVALID_REQUEST, type AppServer, type ThreadOwner, type ThreadParams } from "./server"
import { shellScript } from "./shell"
import { CodexSubagents } from "./subagents"
import { revert } from "./threads"
import { makeTokenBreakdown, nonNegative } from "../../engine/usage"

const RETRY_PROGRESS = /\b(\d+)\s*\/\s*(\d+)\b/
const DEFAULT_SUMMARY: ReasoningSummary = "auto"
// Codex retries without limit while it waits for the network, and may never resume.
const RETRY_STALL_MS = 10 * 60_000
const MODEL_OUTPUT = new Set(["item/started", "item/agentMessage/delta", "turn/plan/updated"])
const CAPACITY_RETRIES = 5
const CAPACITY_FIRST_WAIT_MS = 2_000
const CAPACITY_LONGEST_WAIT_MS = 30_000
const SERVER_OVERLOADED = "serverOverloaded"

class Turn {
  id?: string
  begun = false
  model?: string
  attempt = 0
  answered = false
  answer?: string
  refusesSteers = false
  reportsMessages = false
  recorded = false
  hookStop?: string
  failure?: string
  capacityRetries = 0
  backoff?: { readonly failed: CodexTurn; readonly timer: ReturnType<typeof setTimeout> }
  readonly denials = new Map<string, string>()
  readonly terminals = new Set<string>()
  readonly compacts: boolean
  readonly open = new Map<string, CodexItem>()
  readonly streamingText = new Map<string, string>()
  readonly replies = new Set<string>()
  // Codex may abandon a reply on a dropped connection and stream it again under a new id, never completing the first.
  readonly retriedReplies = new Map<string, boolean>()
  readonly started: Promise<string | undefined>
  private resolve!: (id: string | undefined) => void
  retryError?: string
  private stall?: ReturnType<typeof setTimeout>

  constructor(
    readonly message: string,
    readonly text: string,
    readonly images: readonly ImageAttachment[],
  ) {
    this.started = new Promise((resolve) => (this.resolve = resolve))
    this.compacts = !images.length && isCompactCommand(text, true)
    // Codex records no message for a compaction, so a Stop does not drop one.
    this.recorded = this.compacts
  }

  start(id: string) {
    this.id = id
    this.begun = true
    this.resolve(id)
  }

  end() {
    this.resolve(undefined)
    this.progressed()
    clearTimeout(this.backoff?.timer)
  }

  retried(error: string, stalled: () => void) {
    this.retryError = error
    this.stall ??= setTimeout(stalled, RETRY_STALL_MS)
  }

  progressed() {
    clearTimeout(this.stall)
    this.stall = undefined
    this.retryError = undefined
  }
}

interface LoadedThread {
  readonly thread: { readonly id: string }
  readonly model: string
}

type UserItem = Extract<ThreadItem, { type: "user" }>

interface Child {
  readonly parent: string
  readonly release: () => void
  turn?: { readonly id: string; readonly terminals: Set<string> }
}

type Command = Extract<CodexItem, { type: "commandExecution" }>

type WaitingRequest = CodexRequest & { readonly resolve: (reply: unknown) => void; readonly rpcId: RequestId }

export class CodexSession implements DriverSession, ThreadOwner {
  private threadId?: string
  private loading?: Promise<string>
  private threadModel?: string
  private models: readonly CodexModel[] = []
  private release?: () => void
  private children = new Map<string, Child>()
  private subagents: CodexSubagents
  private loaded = false
  private closed = false
  private readonly emit: Emit
  private turn?: Turn
  private untaken: SteerBuffer
  private stop: Stop
  private settings: RunSettings
  private announced?: string
  private requests: RequestBroker<unknown, WaitingRequest>
  private files = new Map<string, readonly string[]>()
  private failedServers = new Set<string>()
  private commands = new Map<string, Command>()
  private background = new Map<string, BackgroundTask>()

  constructor(
    private readonly dir: string,
    emit: Emit,
    private readonly options: DriverSessionConfig,
    private readonly server: AppServer,
    private readonly catalog: ModelCatalog,
    private readonly presenter: CometToolPresenter = NULL_PRESENTER,
  ) {
    this.emit = (event) => void (this.closed || emit(event))
    this.threadId = options.resume
    this.settings = options.settings
    this.stop = new Stop(this.emit)
    this.requests = new RequestBroker(this.emit)
    this.untaken = new SteerBuffer(this.emit, options.onUnsent)
    this.subagents = new CodexSubagents(dir, this.emit, presenter)
  }

  get busy() {
    return this.turn !== undefined
  }

  async configure(settings: RunSettings) {
    this.settings = settings
  }

  send(text: string, images: readonly ImageAttachment[] = []) {
    const id = crypto.randomUUID()
    this.emit({ kind: "item", item: userItem(id, text, images) })
    this.run(id, text, images)
  }

  steer(text: string, images: readonly ImageAttachment[] = []) {
    if (!this.turn) return this.send(text, images)
    const item = userItem(crypto.randomUUID(), text, images, true)
    if (this.stop.pending) return this.keepWaiting(item)
    this.untaken.add(item)
    void this.steerInto(this.turn, item.id)
  }

  get refusesSteers() {
    return this.turn?.refusesSteers ?? false
  }

  async interrupt() {
    const turn = this.turn
    if (!turn || !this.stop.begin()) return
    const backoff = turn.backoff
    if (backoff) {
      clearTimeout(backoff.timer)
      turn.backoff = undefined
      return this.complete(backoff.failed)
    }
    const turnId = await turn.started
    const threadId = this.threadId
    if (turnId === undefined || this.turn !== turn || !threadId) return
    await Promise.all([this.server.request("turn/interrupt", { threadId, turnId }), ...this.stopAgents()])
    await this.endTerminals(threadId, turn)
  }

  private stopAgents(ids?: readonly string[]) {
    return [...this.children].flatMap(([threadId, child]) => (child.turn && (!ids || ids.includes(threadId)) ? [this.server.request("turn/interrupt", { threadId, turnId: child.turn.id }).catch(() => undefined)] : []))
  }

  private async endTerminals(threadId: string, turn: Turn) {
    const terminals = [...[...turn.terminals].map((processId) => [threadId, processId] as const), ...[...this.children].flatMap(([id, child]) => [...(child.turn?.terminals ?? [])].map((processId) => [id, processId] as const))]
    if (!terminals.length) return
    await Promise.all(terminals.map(([id, processId]) => this.server.request("thread/backgroundTerminals/terminate", { threadId: id, processId }).catch(() => undefined)))
    const ids = [...this.commands].flatMap(([id, command]) => (command.processId && turn.terminals.has(command.processId) ? [id] : []))
    if (ids.length) await this.settleExited(threadId, ids, "interrupted")
  }

  forceStop(): boolean {
    if (!this.stop.pending) return false
    this.dismissRequests()
    this.subagents.stopRunning()
    const turnCommands = [...this.commands.entries()]
      .filter(([, command]) => !command.processId || this.turn?.terminals.has(command.processId))
      .map(([id]) => id)
    if (turnCommands.length) this.settleCommands(turnCommands, "interrupted")
    this.settleOpen("interrupted")
    this.emit({ kind: "item", item: forcedStop(this.turn?.message) })
    this.untaken.returnToQueue()
    this.endTurn()
    return true
  }

  async stopTasks(ids: readonly string[]) {
    const threadId = this.threadId
    if (!threadId) return
    await Promise.all(this.stopAgents(ids))
    const ending = ids.flatMap((id) => {
      const processId = this.commands.get(id)?.processId
      return processId ? [{ id, processId }] : []
    })
    const ended = await Promise.all(ending.map(({ id, processId }) => this.server.request("thread/backgroundTerminals/terminate", { threadId, processId }).then(() => [id], () => [])))
    this.settleCommands(ended.flat(), "interrupted")
  }

  async rewind(message: string) {
    const threadId = this.threadId
    if (!threadId) throw new Error("The thread has not started yet.")
    return revert(this.server, threadId, message, async () => {
      if (this.loading) return this.loading
      this.models = await this.catalog.get()
      return this.load(this.models, await this.readConfig())
    })
  }

  answerPermission(requestId: string, answer: PermissionAnswer) {
    const request = this.requests.get(requestId)
    if (!request || !asksApproval(request)) return
    this.requests.settle(request, request.reply(answer))
    if (answer === "cancel" && request.interruptsOnCancel) void this.interrupt()
  }

  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined) {
    const request = this.requests.get(requestId)
    if (request && !asksApproval(request)) this.requests.settle(request, request.reply(answers))
  }

  close() {
    this.untaken.returnToQueue()
    this.dismissRequests()
    this.stop.clear()
    this.closed = true
    if (!this.turn || this.turn.begun || this.turn.backoff) this.leave(this.turn)
  }

  private leave(turn: Turn | undefined) {
    turn?.end()
    if (turn) this.stopTurn(turn)
    if (this.loaded && this.threadId) void this.server.unsubscribe(this.threadId)
    this.loaded = false
    this.release?.()
    this.release = undefined
    for (const id of this.children.keys()) void this.letGo(id)
  }

  private stopTurn(turn: Turn) {
    if (turn.id && this.threadId) void this.server.request("turn/interrupt", { threadId: this.threadId, turnId: turn.id }).catch(() => undefined)
  }

  notify(method: string, params: ThreadParams) {
    if (params.threadId !== this.threadId) return this.notifyChild(method, params)
    if (MODEL_OUTPUT.has(method)) this.turn?.progressed()
    switch (method) {
      case "turn/started":
        return this.started((params.turn as CodexTurn).id)
      case "model/rerouted":
        return this.rerouted(String(params.toModel))
      case "item/started":
      case "item/completed":
        return this.item(params.item as CodexItem, method === "item/completed")
      case "item/agentMessage/delta": {
        const id = String(params.itemId)
        const delta = String(params.delta)
        if (this.turn) this.turn.streamingText.set(id, (this.turn.streamingText.get(id) ?? "") + delta)
        return this.emit({ kind: "text.delta", id, delta })
      }
      case "turn/plan/updated":
        return this.emit({ kind: "item", item: planStep(params as ThreadParams & PlanUpdate) })
      case "thread/tokenUsage/updated":
        return this.context(params.tokenUsage as TokenUsage)
      case "error":
        return this.retry(params as ThreadParams & { error: TurnError; willRetry: boolean })
      case "serverRequest/resolved":
        return this.settled(params.requestId as RequestId)
      case "mcpServer/startupStatus/updated":
        return this.serverStatus(params as ThreadParams & McpStartup)
      case "hook/completed":
        return this.hookCompleted(params as ThreadParams & HookCompleted)
      case "item/autoApprovalReview/completed":
        return this.reviewed(params as ThreadParams & AutoReview)
      case "turn/completed":
        return this.complete(params.turn as CodexTurn)
    }
  }

  request(method: string, params: ThreadParams, rpcId: RequestId): Promise<unknown> | undefined {
    const asked = readRequest(method, params, this.dir, rpcId, (itemId) => this.files.get(itemId), acceptsPrompts(this.settings.permissionMode), this.options.tools)
    if (!asked) return undefined
    if ("answer" in asked) return Promise.resolve(asked.answer)
    if (this.closed) return Promise.resolve(asked.dismissed)
    return new Promise((resolve) => this.requests.add({ ...asked, resolve, rpcId }))
  }

  lost(error: Error) {
    this.loading = undefined
    this.loaded = false
    this.release = undefined
    this.children.clear()
    const hadSubagents = this.subagents.running
    this.subagents.stopRunning()
    this.settleCommands([...this.commands.keys()], "failed")
    if (this.turn) {
      this.fail(error)
    } else {
      if (hadSubagents) this.emit({ kind: "item", item: errorItem(new Error("Codex exited while its subagents were still running.")) })
      this.dismissRequests()
    }
  }

  private run(message: string, text: string, images: readonly ImageAttachment[]) {
    const turn = (this.turn = new Turn(message, text, images))
    this.emit({ kind: "status", busy: true })
    this.begin(turn, this.inputFor(text, images), message)
    return turn
  }

  private async inputFor(text: string, images: readonly ImageAttachment[]): Promise<object[]> {
    const name = leadingCommand(text)
    const skill = name ? (await listSkills(this.server, this.dir).catch(() => [])).find((found) => found.name === name) : undefined
    return [...(skill ? [skillInput(skill)] : []), ...userInput(text, images)]
  }

  private begin(turn: Turn, input: readonly object[] | Promise<readonly object[]>, message?: string) {
    void this.startTurn(turn, input, message).catch((error) => {
      if (this.closed) this.leave(turn)
      else if (this.turn === turn) this.fail(error)
    })
  }

  private async startTurn(turn: Turn, input: readonly object[] | Promise<readonly object[]>, message: string | undefined) {
    const reading = this.readConfig()
    this.models = await this.catalog.get()
    const config = await reading
    if (this.closed) return this.leave(turn)
    const threadId = await this.load(this.models, config)
    if (this.closed) return this.leave(turn)
    const summary = config?.model_reasoning_summary ?? DEFAULT_SUMMARY
    const chosen = turnModel(this.models, this.settings, config)
    turn.model = chosen.model ?? this.threadModel
    if (turn.compacts) return void (await this.server.request("thread/compact/start", { threadId }))
    const sent = await input
    if (this.closed) return this.leave(turn)
    const { turn: started } = await this.server.request<{ turn: CodexTurn }>("turn/start", {
      threadId,
      ...(message ? { clientUserMessageId: message } : {}),
      input: sent,
      summary,
      ...runPolicy(this.settings.permissionMode),
      ...chosen,
      ...(this.options.outputSchema ? { outputSchema: this.options.outputSchema } : {}),
    })
    turn.id ??= started.id
    if (this.closed) {
      if (turn.begun || this.turn !== turn) return this.leave(turn)
      this.stopTurn(turn)
    }
    if (started.startedAt !== null) this.started(started.id)
  }

  private async readConfig(): Promise<CodexConfig | undefined> {
    const read = await this.server.request<CodexConfigRead>("config/read", { cwd: this.dir, includeLayers: false }).catch(() => undefined)
    return read?.config
  }

  private async steerInto(turn: Turn, id: string) {
    const turnId = await turn.started
    const item = this.untaken.get(id)
    if (this.closed || !item) return
    if (this.turn === turn && this.stop.pending) return this.keepWaiting(item)
    try {
      if (turnId === undefined || !this.threadId) throw new Error("The turn ended before the message joined it.")
      await this.server.request("turn/steer", { threadId: this.threadId, expectedTurnId: turnId, clientUserMessageId: id, input: await this.inputFor(item.text, item.images ?? []) })
      if (!turn.reportsMessages) this.untaken.take(id, false)
      else this.untaken.markAccepted(id)
    } catch {
      if (this.closed || !this.untaken.has(id)) return
      if (!this.turn) return this.startWith([item])
      if (this.turn !== turn) return void this.steerInto(this.turn, id)
      if (this.stop.pending) return this.keepWaiting(item)
      turn.refusesSteers = true
      this.untaken.returnToQueue((entry) => entry.id === id)
    }
  }

  private keepWaiting(item: UserItem) {
    if (this.untaken.has(item.id)) this.untaken.setWaiting(item.id)
    else this.untaken.add({ ...item, waiting: true })
  }

  private startWith(items: readonly UserItem[]) {
    this.emit({ kind: "items.remove", ids: items.map((item) => item.id) })
    const [first, ...rest] = items.map(({ waiting: _, steered: _steered, ...item }): UserItem => item)
    if (!first) return
    for (const item of items) this.untaken.take(item.id, false)
    this.emit({ kind: "item", item: first })
    const turn = this.run(first.id, first.text, first.images ?? [])
    for (const item of rest) {
      const steered = { ...item, steered: true }
      this.untaken.add(steered)
      void this.steerInto(turn, item.id)
    }
  }

  private load(models: readonly CodexModel[], config: CodexConfig | undefined): Promise<string> {
    this.loading ??= this.open(models, config).catch((error) => {
      this.loading = undefined
      throw error
    })
    return this.loading
  }

  private async open(models: readonly CodexModel[], config: CodexConfig | undefined): Promise<string> {
    const { model } = turnModel(models, this.settings, config)
    const tools = this.options.tools
    const params = {
      cwd: this.dir,
      ...threadPolicy(this.settings.permissionMode),
      ...(model ? { model } : {}),
      config: { ...THREAD_CONFIG, ...suppressedMcpServers(config, tools?.name ?? this.presenter.serverName), ...(tools ? toolServer(tools) : {}) },
      ...(tools ? { developerInstructions: [config?.developer_instructions?.trim(), tools.instructions].filter(Boolean).join("\n\n") } : {}),
    }
    const resume = this.threadId
    const request = resume
      ? this.server.reopen<LoadedThread>("thread/resume", { threadId: resume, ...params, excludeTurns: true })
      : this.server.request<LoadedThread>("thread/start", { ...params, ...(this.options.ephemeral ? { ephemeral: true } : {}) })
    const response = await request.catch((error) => {
      throw resume && threadGone(error, resume) ? this.forget() : error
    })
    this.threadModel = response.model
    this.loaded = true
    this.threadId = response.thread.id
    if (this.closed) return response.thread.id
    this.release = this.server.own(response.thread.id, this)
    if (response.thread.id !== resume) this.options.onSessionId(response.thread.id)
    return response.thread.id
  }

  private forget(): Error {
    this.threadId = undefined
    if (!this.closed) this.options.onSessionLost?.()
    return conversationLost("Codex")
  }

  private started(turnId: string) {
    const turn = this.turn
    if (!turn) return
    turn.start(turnId)
    if (this.closed) return this.leave(turn)
    if (turn.model) this.announce(turn.model)
  }

  private rerouted(model: string) {
    if (this.turn) this.turn.model = model
    this.announce(model)
  }

  private announce(model: string) {
    const name = modelName(this.models, model)
    if (name && name !== this.announced) {
      this.announced = name
      this.emit({ kind: "init", model: name })
    }
  }

  private item(item: CodexItem, done: boolean) {
    if (this.threadId) this.claimAgents(item, this.threadId)
    this.subagents.item(item)
    if (item.type === "userMessage" && this.turn && (item.clientId === null || item.clientId === this.turn.message)) this.turn.recorded = true
    if (item.type === "userMessage" && item.clientId) {
      if (this.turn?.message === item.clientId) this.turn.reportsMessages = true
      this.untaken.take(item.clientId, false)
    }
    if (item.type === "fileChange") this.files.set(item.id, changedPaths(this.dir, item.changes))
    if (item.type === "commandExecution") {
      if (done) this.commands.delete(item.id)
      else this.commands.set(item.id, item)
      if (done) this.leaveBackground([item.id])
      if (item.processId) {
        if (done) this.turn?.terminals.delete(item.processId)
        else this.turn?.terminals.add(item.processId)
      }
    }
    if (item.type === "agentMessage") {
      if (done) this.turn?.streamingText.delete(item.id)
      else if (this.turn) this.turn.streamingText.set(item.id, item.text)
    }
    if (mayStayOpen(item)) {
      if (done) this.turn?.open.delete(item.id)
      else this.turn?.open.set(item.id, item)
    }
    if (this.turn && item.type === "agentMessage" && item.phase !== "commentary") this.reply(this.turn, item, done)
    if (done && this.turn && answers(item) && item.type === "agentMessage") {
      this.turn.answered = true
      this.turn.answer = item.text
    }
    for (const found of threadItems(this.dir, this.withDenial(item), done, done ? Date.now() : undefined, this.presenter)) this.emit({ kind: "item", item: found })
    if (done && item.type === "contextCompaction") this.emit({ kind: "context", reading: null })
  }

  private reviewed({ targetItemId, review }: AutoReview) {
    const rationale = review.rationale?.trim()
    if (review.status === "denied" && targetItemId && rationale) this.turn?.denials.set(targetItemId, `Auto-review denied this command: ${rationale}`)
  }

  private withDenial(item: CodexItem): CodexItem {
    const denial = item.type === "commandExecution" && item.status === "declined" ? this.turn?.denials.get(item.id) : undefined
    return denial && item.type === "commandExecution" ? { ...item, aggregatedOutput: denial } : item
  }

  private reply(turn: Turn, item: CodexItem, done: boolean) {
    if (!done) return void turn.replies.add(item.id)
    turn.replies.delete(item.id)
    turn.retriedReplies.delete(item.id)
    if (answers(item)) for (const id of turn.retriedReplies.keys()) turn.retriedReplies.set(id, true)
  }

  private notifyChild(method: string, params: ThreadParams) {
    const threadId = params.threadId
    if (threadId === undefined) return
    const child = this.children.get(threadId)
    if (child && method === "turn/started") child.turn = { id: (params.turn as CodexTurn).id, terminals: new Set() }
    if (child && method === "turn/completed" && child.turn?.id === (params.turn as CodexTurn).id) child.turn = undefined
    const found = params.item as CodexItem | undefined
    if (child?.turn && found?.type === "commandExecution" && found.processId) {
      if (method === "item/started") child.turn.terminals.add(found.processId)
      if (method === "item/completed") child.turn.terminals.delete(found.processId)
    }
    if (method === "item/started" || method === "item/completed") {
      this.claimAgents(params.item as CodexItem, threadId)
      this.subagents.item(params.item as CodexItem)
    }
    this.subagents.notify(threadId, method, params)
    if (method === "serverRequest/resolved") this.settled(params.requestId as RequestId)
    const ended = method === "turn/completed" || (method === "item/completed" && (params.item as CodexItem).type === "commandExecution")
    if (this.closed && ended) void this.letGo(threadId)
  }

  private claimAgents(item: CodexItem, parent: string) {
    const ids = item.type === "collabAgentToolCall" ? item.receiverThreadIds : item.type === "subAgentActivity" ? [item.agentThreadId] : []
    for (const id of ids) {
      if (this.children.has(id)) continue
      this.children.set(id, { parent, release: this.server.own(id, this) })
      if (this.closed) void this.letGo(id)
    }
  }

  private async letGo(id: string) {
    const startedAgents = () => [...this.children.values()].some((child) => child.parent === id)
    if (startedAgents()) return
    const idle = await this.idle(id).catch(() => false)
    const child = this.children.get(id)
    if (!idle || !child || startedAgents()) return
    this.children.delete(id)
    child.release()
    void this.server.unsubscribe(id)
    if (this.children.has(child.parent)) void this.letGo(child.parent)
  }

  private async idle(threadId: string): Promise<boolean> {
    const { thread } = await this.server.request<{ thread: { status: ThreadStatus } }>("thread/read", { threadId, includeTurns: false })
    return thread.status.type !== "active" && (await this.liveTerminals(threadId)).size === 0
  }

  private context(usage: TokenUsage) {
    const maxTokens = usage.modelContextWindow
    if (!maxTokens) return
    const tokens = usage.last.totalTokens
    const last = tokenBreakdown(usage.last)
    const total = tokenBreakdown(usage.total)
    this.emit({
      kind: "context",
      reading: {
        percent: Math.min(100, (tokens / maxTokens) * 100),
        tokens,
        maxTokens,
        ...(last ? { last } : {}),
        ...(total ? { total } : {}),
      },
    })
  }

  // A retry without "2/5" in its text has no limit: Codex drops the count while it waits for the network.
  private retry({ error, willRetry }: { error: TurnError; willRetry: boolean }) {
    const turn = this.turn
    if (turn && !willRetry) turn.failure = errorCode(error)
    if (!willRetry || !turn) return
    const progress = RETRY_PROGRESS.exec(error.message)
    turn.attempt = progress ? Number(progress[1]) : turn.attempt + 1
    for (const id of turn.replies) if (!turn.retriedReplies.has(id)) turn.retriedReplies.set(id, false)
    turn.retried(error.message, () => this.stalled(turn))
    this.emit({ kind: "retry", attempt: turn.attempt, ...(progress ? { maxRetries: Number(progress[2]) } : {}), delayMs: 0, error: error.message })
  }

  private stalled(turn: Turn) {
    if (this.turn !== turn || this.stop.pending) return
    this.stopTurn(turn)
    this.fail(new Error(`Codex did not recover from a failed request in ${RETRY_STALL_MS / 60_000} minutes, so the turn was stopped. Codex said: ${turn.retryError}`))
  }

  private settled(rpcId: RequestId) {
    const request = this.requests.find((found) => found.rpcId === rpcId)
    if (request) this.requests.settle(request, request.dismissed)
  }

  private complete(ended: CodexTurn) {
    const turn = this.turn
    if (!turn || turn.backoff || (turn.id !== undefined && turn.id !== ended.id)) return
    if (this.closed) return this.leave(turn)
    this.dismissRequests()
    this.settleOpen(ended.status)
    if (this.goesOnAtCapacity(turn, ended)) return
    this.dropAbandoned(turn, ended)
    if (turn.hookStop) this.emit({ kind: "item", item: hookStopItem(ended.id, turn.hookStop, turn.answered) })
    if (ended.status === "failed") this.emit({ kind: "item", item: turnError(ended) })
    const result = turnResult(ended, turn.message, this.stop.pending)
    const output = this.options.outputSchema && ended.status === "completed" ? parsedOutput(turn.answer) : undefined
    this.emit({ kind: "item", item: output === undefined ? result : { ...result, output } })
    const firstDropped = droppedFirst(turn, ended)
    const trailing = this.untaken.values().filter((item) => item.waiting || this.untaken.isAccepted(item.id))
    const unread = [...(firstDropped ? [userItem(turn.message, turn.text, turn.images)] : []), ...trailing]
    const goesOn = unread.some((item) => item.waiting)
    if (!goesOn && unread.length) {
      if (firstDropped) {
        for (const item of trailing) this.untaken.take(item.id, false)
        this.emit({ kind: "items.remove", ids: unread.map((item) => item.id) })
        this.options.onUnsent?.(unread.map(({ id, text, images }) => ({ id, text, ...(images?.length ? { images } : {}) })))
      } else {
        this.untaken.returnToQueue((item) => !!item.waiting || this.untaken.isAccepted(item.id))
      }
    }
    this.clearTurn()
    if (goesOn) this.startWith(unread)
    else this.emit({ kind: "status", busy: false })
    if (this.commands.size && this.threadId) void this.settleExited(this.threadId, [...this.commands.keys()], ended.status)
  }

  private goesOnAtCapacity(turn: Turn, ended: CodexTurn): boolean {
    if (ended.status !== "failed" || this.stop.pending || turn.compacts || turn.capacityRetries >= CAPACITY_RETRIES) return false
    if ((errorCode(ended.error) ?? turn.failure) !== SERVER_OVERLOADED) return false
    this.untaken.returnToQueue((item) => this.untaken.isAccepted(item.id))
    turn.end()
    const next = (this.turn = new Turn(turn.message, turn.text, turn.images))
    next.capacityRetries = turn.capacityRetries + 1
    next.recorded = true
    next.reportsMessages = turn.reportsMessages
    const delayMs = Math.min(CAPACITY_FIRST_WAIT_MS * 2 ** (next.capacityRetries - 1), CAPACITY_LONGEST_WAIT_MS)
    const timer = setTimeout(() => {
      next.backoff = undefined
      this.begin(next, [])
    }, delayMs)
    next.backoff = { failed: ended, timer }
    this.emit({ kind: "retry", attempt: next.capacityRetries, maxRetries: CAPACITY_RETRIES, delayMs, error: turnError(ended).message })
    return true
  }

  private dropAbandoned(turn: Turn, ended: CodexTurn) {
    if (ended.status !== "completed") return
    const ids = [...turn.retriedReplies].flatMap(([id, replaced]) => (replaced && !ended.items.some((found) => found.id === id) ? [id] : []))
    if (ids.length) this.emit({ kind: "items.remove", ids })
  }

  private async settleExited(threadId: string, ids: readonly string[], status: CodexTurn["status"]) {
    const live = await this.liveTerminals(threadId).catch(() => undefined)
    if (!live) return
    const claimed = new Set([...this.commands.values()].flatMap((command) => (command.processId ? [command.processId] : [])))
    const unclaimed = [...live].some((processId) => !claimed.has(processId))
    this.settleCommands(
      ids.filter((id) => {
        const processId = this.commands.get(id)?.processId
        return processId ? !live.has(processId) : !unclaimed
      }),
      status,
    )
    this.enterBackground(ids)
  }

  private enterBackground(ids: readonly string[]) {
    const now = Date.now()
    const entering = ids.flatMap((id) => {
      const command = this.commands.get(id)
      return command?.processId && !this.background.has(id) ? [{ id, label: firstLine(shellScript(command.command)), startedAt: now }] : []
    })
    if (!entering.length) return
    for (const task of entering) this.background.set(task.id, task)
    this.emit({ kind: "background", tasks: [...this.background.values()] })
  }

  private leaveBackground(ids: readonly string[]) {
    const left = ids.filter((id) => this.background.delete(id))
    if (left.length) this.emit({ kind: "background", tasks: [...this.background.values()] })
  }

  private async liveTerminals(threadId: string): Promise<Set<string>> {
    const live = new Set<string>()
    let cursor: string | null = null
    do {
      const page: BackgroundTerminals = await this.server.request("thread/backgroundTerminals/list", { threadId, ...(cursor === null ? {} : { cursor }) })
      for (const terminal of page.data) live.add(terminal.processId)
      cursor = page.nextCursor
    } while (cursor !== null)
    return live
  }

  private settleCommands(ids: readonly string[], status: CodexTurn["status"]) {
    for (const id of ids) {
      const command = this.commands.get(id)
      if (!command) continue
      this.commands.delete(id)
      for (const item of unfinishedItems(this.dir, command, status)) this.emit({ kind: "item", item })
    }
    this.leaveBackground(ids)
  }

  private serverStatus({ name, status, error }: McpStartup) {
    if (status === "ready") return void this.failedServers.delete(name)
    if (status !== "failed" || this.failedServers.has(name)) return
    this.failedServers.add(name)
    const text = error?.trim() ? `MCP server ${name} did not start.\n${error.trim()}` : `MCP server ${name} did not start.`
    this.emit({ kind: "item", item: { type: "notice", id: `mcp-failed:${crypto.randomUUID()}`, text, warning: true } })
  }

  private hookCompleted({ turnId, run }: HookCompleted) {
    const turn = this.turn
    if (!turn || turnId === null || turn.id !== turnId) return
    const entries = (kind: HookEntry["kind"]) => run.entries.flatMap((entry) => (entry.kind === kind && entry.text.trim() ? [entry.text.trim()] : [])).join("\n")
    const warning = entries("warning")
    if (warning) this.emit({ kind: "item", item: { type: "notice", id: `hook-warning:${crypto.randomUUID()}`, text: `The ${run.eventName} hook warned.\n${warning}`, warning: true } })
    if (run.status !== "stopped") return
    const reason = entries("stop")
    const text = reason ? `The ${run.eventName} hook stopped the turn.\n${reason}` : `The ${run.eventName} hook stopped the turn.`
    turn.hookStop = turn.hookStop ? `${turn.hookStop}\n${text}` : text
  }

  private clearTurn() {
    this.stop.clear()
    this.turn?.end()
    this.turn = undefined
  }

  private endTurn() {
    this.clearTurn()
    this.emit({ kind: "status", busy: false })
  }

  private fail(error: unknown) {
    this.dismissRequests()
    this.settleOpen("failed")
    this.emit({ kind: "item", item: errorItem(error) })
    this.untaken.returnToQueue()
    this.endTurn()
  }

  private settleOpen(status: CodexTurn["status"]) {
    for (const open of this.turn?.open.values() ?? []) for (const item of unfinishedItems(this.dir, open, status, this.presenter)) this.emit({ kind: "item", item })
    this.turn?.open.clear()
    if (!this.turn?.streamingText.size) return
    const at = Date.now()
    for (const [id, text] of this.turn.streamingText) {
      if (this.turn.retriedReplies.get(id)) continue
      this.emit({ kind: "item", item: { type: "text", id, text, done: true, ...(text.trim() ? { interrupted: true } : {}), at } })
    }
    this.turn.streamingText.clear()
  }

  private dismissRequests() {
    this.requests.settleAll((request) => request.dismissed)
  }
}

// Match Codex's exact words only, since a match drops the thread.
const threadGone = (error: unknown, threadId: string) => error instanceof RpcError && error.code === INVALID_REQUEST && error.reason === `no rollout found for thread id ${threadId}`

// Codex may answer `turn/start`, then drop the first message if a Stop ends the turn before it records it.
const droppedFirst = (turn: Turn, ended: CodexTurn) => ended.status === "interrupted" && !turn.recorded && !ended.items.some((item) => item.type === "userMessage")

function errorCode(error: TurnError | null | undefined): string | undefined {
  const info = error?.codexErrorInfo
  return typeof info === "string" ? info : info ? Object.keys(info)[0] : undefined
}

const answers = (item: CodexItem) => item.type === "agentMessage" && item.phase !== "commentary" && item.text.trim() !== ""

function hookStopItem(turnId: string, reason: string, answered: boolean): ThreadItem {
  const id = `hook-stop:${turnId}`
  return answered ? { type: "notice", id, text: reason, warning: true, stopsTurn: true } : { type: "error", id, message: reason }
}

const THREAD_CONFIG = { mcp_optional_startup_grace_ms: 10_000, "features.concurrent_reasoning_summaries": true }

function suppressedMcpServers(config: CodexConfig | undefined, serverName: string): Record<string, boolean> {
  return Object.fromEntries(
    Object.keys(config?.mcp_servers ?? {})
      .filter((name) => name !== serverName && !name.includes("."))
      .map((name) => [`mcp_servers.${name}.enabled`, false]),
  )
}

const toolServer = (tools: McpEndpoint) => ({
  [`mcp_servers.${tools.name}`]: { url: tools.url, http_headers: { Authorization: tools.authorization }, tool_timeout_sec: tools.timeoutMs / 1000, omit_tools_from: ["code_mode", "deferred"] },
})

function tokenBreakdown(bucket?: TokenUsageBucket): ContextTokenBreakdown | undefined {
  if (!bucket || (typeof bucket.inputTokens !== "number" && typeof bucket.outputTokens !== "number")) return undefined
  // Codex reports `inputTokens` inclusive of `cachedInputTokens`.
  return makeTokenBreakdown({
    inputTokens: nonNegative(bucket.inputTokens),
    cachedInputTokens: nonNegative(bucket.cachedInputTokens),
    outputTokens: nonNegative(bucket.outputTokens),
    reasoningTokens: nonNegative(bucket.reasoningOutputTokens),
  })
}

function parsedOutput(answer: string | undefined): unknown {
  if (answer === undefined) return undefined
  try {
    return JSON.parse(answer)
  } catch {
    return undefined
  }
}
