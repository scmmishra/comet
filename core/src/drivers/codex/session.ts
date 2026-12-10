import { isCompactCommand, type BackgroundTask, type ImageAttachment, type PermissionAnswer, type RunSettings, type ThreadItem } from "@comet/protocol"
import { firstLine } from "../../platform/text"
import { NULL_PRESENTER, type DriverSession, type CometToolPresenter, type Emit, type McpEndpoint, type DriverSessionConfig } from "../../engine/driver"
import { RpcError, type RequestId } from "../../platform/json-rpc"
import { RequestBroker } from "../../engine/requests"
import { SteerBuffer } from "../../engine/steers"
import { Stop } from "../../engine/stopping"
import { conversationLost, errorItem, forcedStop, userItem } from "../../engine/turn-items"
import { turnError, turnResult } from "./history"
import { userInput } from "./input"
import { changedPaths, mayStayOpen, planStep, threadItems, unfinishedItems } from "./items"
import { modelName, turnModel, type ModelCatalog } from "./models"
import { acceptsPrompts, runPolicy, threadPolicy } from "./permissions"
import type { BackgroundTerminals, CodexConfig, CodexConfigRead, CodexItem, CodexModel, AutoReview, CodexTurn, HookCompleted, HookEntry, McpStartup, PlanUpdate, ReasoningSummary, ThreadStatus, TokenUsage, TurnError } from "./protocol"
import { asksApproval, readRequest, type CodexRequest } from "./requests"
import { INVALID_REQUEST, type AppServer, type ThreadOwner, type ThreadParams } from "./server"
import { shellScript } from "./shell"
import { CodexSubagents } from "./subagents"
import { revert } from "./threads"

/** How a retry notice gives its attempt, such as "Reconnecting... 2/5". */
const RETRY_PROGRESS = /\b(\d+)\s*\/\s*(\d+)\b/
/** The reasoning summary a turn asks for when Codex's config sets none. */
const DEFAULT_SUMMARY: ReasoningSummary = "auto"
/**
 * How long a streak of retries may run before the turn fails, as in T3 Code. Codex retries with no limit while
 * it waits for the network, and T3 Code saw it announce a retry and never resume. A retry that works resumes
 * within about 75 seconds, after T3 Code.
 */
const RETRY_STALL_MS = 10 * 60_000
/**
 * What Codex says once the model writes again, which ends a streak of retries, after T3 Code. Codex goes on
 * reporting token usage, hooks and MCP servers while it retries, so those do not end one. Comet opts out of
 * the reasoning deltas, so a thought ends a streak when it starts.
 */
const MODEL_OUTPUT = new Set(["item/started", "item/agentMessage/delta", "turn/plan/updated"])
/**
 * How often, and after how long, a turn the model was at capacity for goes on, as in T3 Code. Codex may end
 * such a turn without retrying it. Each wait is twice the last, from 2 seconds up to 30.
 */
const CAPACITY_RETRIES = 5
const CAPACITY_FIRST_WAIT_MS = 2_000
const CAPACITY_LONGEST_WAIT_MS = 30_000
/** The code Codex gives a turn the model was at capacity for. */
const SERVER_OVERLOADED = "serverOverloaded"

/**
 * A turn, from the message that opens it until it ends. Codex names it in its answer to `turn/start`.
 * A turn may wait behind another before it starts, and `started` resolves once it has, or once it
 * ended without starting.
 */
class Turn {
  id?: string
  /** Whether Codex has started the turn. */
  begun = false
  /** The model the turn runs on, by id. */
  model?: string
  /** The turn's last retry of a failed request. */
  attempt = 0
  /** Whether the turn has given an answer, not only commentary before a tool call. */
  answered = false
  /** The turn's last answer. Codex gives the output a turn's schema asked for as its final answer. */
  answer?: string
  /** Set once Codex refused a message steered into the turn, such as one into a review. */
  refusesSteers = false
  /** Whether Codex reports the messages it took with the ids Comet gave them, as it did the turn's first. */
  reportsMessages = false
  /** Whether Codex recorded the turn's first message as an item. A Codex that reports no ids counts as having recorded it. */
  recorded = false
  /** Why a hook stopped the turn, once one has. */
  hookStop?: string
  /** The code of the last error Codex reported in the turn without retrying it. A turn that fails may leave its own code out. */
  failure?: string
  /** How often the turn has gone on after the model was at capacity. */
  capacityRetries = 0
  /** The failed turn this one waits to go on from, after the model was at capacity, with the timer that starts it. */
  backoff?: { readonly failed: CodexTurn; readonly timer: ReturnType<typeof setTimeout> }
  /** Why Codex's Auto-review denied each command it denied in the turn, by the command's item id. */
  readonly denials = new Map<string, string>()
  /** The terminals of the commands the turn started and has not completed, by process id. Stop ends them. */
  readonly terminals = new Set<string>()
  /** Whether the turn compacts the thread rather than sending a message to the model. */
  readonly compacts: boolean
  /** The items the turn started and has not completed, which may stay open for good, by id. Commands are tracked apart, since they may outlive the turn. */
  readonly open = new Map<string, CodexItem>()
  /** Streaming agent message text per open message id so forced stops and failures can finalize partial replies. */
  readonly streamingText = new Map<string, string>()
  /** The replies the turn started and has not completed, by id. Commentary is not a reply. */
  readonly replies = new Set<string>()
  /**
   * The replies that were streaming when Codex retried, by id, each with whether a later reply replaced it.
   * Codex may abandon a reply when its connection drops, and stream it again under a new id, after T3 Code.
   * It never completes the abandoned one.
   */
  readonly retriedReplies = new Map<string, boolean>()
  readonly started: Promise<string | undefined>
  private resolve!: (id: string | undefined) => void
  /** Codex's last error in the running streak of retries. */
  retryError?: string
  /** Fails the turn once a streak of retries has run for `RETRY_STALL_MS`. */
  private stall?: ReturnType<typeof setTimeout>

  constructor(
    readonly message: string,
    readonly text: string,
    readonly images: readonly ImageAttachment[],
  ) {
    this.started = new Promise((resolve) => (this.resolve = resolve))
    // Codex's thread/compact/start RPC takes no prompt text, so only a bare /compact compacts.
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

  /**
   * Codex retries a request. The first retry of a streak starts the wait, and `stalled` runs if the model writes
   * nothing in time. A later retry keeps the wait, so a turn that retries for good still fails.
   */
  retried(error: string, stalled: () => void) {
    this.retryError = error
    this.stall ??= setTimeout(stalled, RETRY_STALL_MS)
  }

  /** The model wrote again, so the streak of retries is over. */
  progressed() {
    clearTimeout(this.stall)
    this.stall = undefined
    this.retryError = undefined
  }
}

/** What Codex answers once it has started or resumed a thread. */
interface LoadedThread {
  readonly thread: { readonly id: string }
  readonly model: string
}

type UserItem = Extract<ThreadItem, { type: "user" }>

/**
 * The thread of an agent Codex started, with the thread that started it, and what releases it from this session.
 * Its running turn, if any, holds the terminals of the commands it started and has not completed, by process id.
 */
interface Child {
  readonly parent: string
  readonly release: () => void
  turn?: { readonly id: string; readonly terminals: Set<string> }
}

/** A command Codex reports. */
type Command = Extract<CodexItem, { type: "commandExecution" }>

/** A request waiting for the user, with what answers Codex and the request's JSON-RPC id. */
type WaitingRequest = CodexRequest & { readonly resolve: (reply: unknown) => void; readonly rpcId: RequestId }

/**
 * One Codex thread. It loads the thread into the shared app-server on its first message, and
 * claims the thread's messages there. It also claims the threads of the agents Codex starts, so their
 * requests for approval reach the tab.
 */
export class CodexSession implements DriverSession, ThreadOwner {
  private threadId?: string
  /** The thread loaded in the app-server, from the first message until the app-server ends. */
  private loading?: Promise<string>
  /** The model the thread started or resumed on, which a turn that names none runs on. */
  private threadModel?: string
  private models: readonly CodexModel[] = []
  /** Releases the thread from this session. */
  private release?: () => void
  /** The threads of Codex's own agents, by id. */
  private children = new Map<string, Child>()
  /** Codex's own agents as the subagents the tab shows. */
  private subagents: CodexSubagents
  /** Whether the app-server has the thread loaded for this session. */
  private loaded = false
  /** Set once the window closes the session. Nothing it hears after that shows. */
  private closed = false
  private readonly emit: Emit
  /** The running turn, from its message until its result. */
  private turn?: Turn
  /**
   * The steered messages Codex has not taken, by id, in order. One marked as waiting was sent after a Stop,
   * and starts the next turn once the stopped one ends. Codex has been asked to take each of the others. It
   * has taken one once it reports it as an item of the thread.
   */
  private untaken: SteerBuffer
  private stop: Stop
  private settings: RunSettings
  /** The model Comet last told the tab runs, by name. */
  private announced?: string
  private requests: RequestBroker<unknown, WaitingRequest>
  /** The paths of each file change Codex reported, by item id, for the request to apply it. */
  private files = new Map<string, readonly string[]>()
  /** The MCP servers whose failure to start the thread shows, until each starts. */
  private failedServers = new Set<string>()
  /** The commands Codex started and has not completed, by id. A command in a background terminal outlives its turn. */
  private commands = new Map<string, Command>()
  /** The commands that outlived their turn in a terminal, by id, for the Background card. */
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

  /** Codex takes the model, effort and permissions with each turn, so the next turn runs with these. */
  async configure(settings: RunSettings) {
    this.settings = settings
  }

  /** Comet names the message, and Codex keeps the name, so the item has the same id live and restored. */
  send(text: string, images: readonly ImageAttachment[] = []) {
    const id = crypto.randomUUID()
    this.emit({ kind: "item", item: userItem(id, text, images) })
    this.run(id, text, images)
  }

  /**
   * The message joins the turn once the turn has started. A turn that ends before the message lands takes it
   * as its next turn instead, and so does a turn the user is stopping.
   */
  steer(text: string, images: readonly ImageAttachment[] = []) {
    if (!this.turn) return this.send(text, images)
    const item = userItem(crypto.randomUUID(), text, images, true)
    if (this.stop.pending) return this.keepWaiting(item)
    this.untaken.add(item)
    void this.steerInto(this.turn, item.id)
  }

  /** Whether the running turn refused a steered message. It would refuse the next one too. */
  get refusesSteers() {
    return this.turn?.refusesSteers ?? false
  }

  /**
   * A turn still waiting to start is stopped once it starts, since Codex stops only a running turn. A turn that
   * waits to go on after the model was at capacity runs nothing, so it ends at once with its failure.
   */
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

  /**
   * Stops the running turn of each agent Codex started, after T3 Code. Codex stops only the turn it is asked
   * to, so the agents would work on after a Stop. An agent whose turn has ended already is left alone. Given
   * `ids`, only the agents whose threads they name stop.
   */
  private stopAgents(ids?: readonly string[]) {
    return [...this.children].flatMap(([threadId, child]) => (child.turn && (!ids || ids.includes(threadId)) ? [this.server.request("turn/interrupt", { threadId, turnId: child.turn.id }).catch(() => undefined)] : []))
  }

  /**
   * Ends the terminals that the stopped turn and its agents' turns opened, after T3 Code. Codex leaves them
   * running when it stops a turn, so a dev server or a long test would go on. Terminals from earlier turns run on.
   * The turn's commands whose terminals are gone then settle as stopped.
   */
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

  /**
   * Ends the terminals of commands running in the background, and stops the turns of Codex's own agents, which
   * show as subagents under their threads' ids. Each command Codex ended settles as stopped.
   */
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

  /**
   * Cuts the thread the session has loaded, so the agents and terminals it runs go on. A session that has not
   * loaded it yet, or lost it, loads it as a turn would.
   */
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

  /**
   * Hands back the messages Codex has not taken, since it drops them as their turn is stopped. It
   * declines every open request and stops a running turn, since the app-server runs on after the session
   * closes. A turn that is still starting is left once it has started, or once its start gave up. Closing
   * also unsubscribes from the thread, after T3 Code, so Codex unloads it once idle. A resume of
   * a thread that is still loaded rejoins it with the config it loaded with, which holds this session's
   * token for Comet's tools. The next session's resume then loads it with its own. The threads of Codex's
   * own agents are let go once their work ends.
   */
  close() {
    this.untaken.returnToQueue()
    this.dismissRequests()
    this.stop.clear()
    this.closed = true
    if (!this.turn || this.turn.begun || this.turn.backoff) this.leave(this.turn)
  }

  /** Stops what a closed session still runs in the app-server, and lets its thread go. */
  private leave(turn: Turn | undefined) {
    turn?.end()
    if (turn) this.stopTurn(turn)
    if (this.loaded && this.threadId) void this.server.unsubscribe(this.threadId)
    this.loaded = false
    this.release?.()
    this.release = undefined
    for (const id of this.children.keys()) void this.letGo(id)
  }

  /** Asks Codex to stop a turn no one waits for any more. */
  private stopTurn(turn: Turn) {
    if (turn.id && this.threadId) void this.server.request("turn/interrupt", { threadId: this.threadId, turnId: turn.id }).catch(() => undefined)
  }

  /** A notification about the thread, or about the thread of one of Codex's own agents. */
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
    // A turn that started as its session closed may still ask.
    if (this.closed) return Promise.resolve(asked.dismissed)
    return new Promise((resolve) => this.requests.add({ ...asked, resolve, rpcId }))
  }

  /** A running turn fails, and the next message loads the thread again. */
  lost(error: Error) {
    this.loading = undefined
    this.loaded = false
    this.release = undefined
    this.children.clear()
    const hadSubagents = this.subagents.running
    this.subagents.stopRunning()
    // The commands ran in the app-server that ended, so none of them completes.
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
    this.begin(turn, userInput(text, images), message)
    return turn
  }

  /** Starts `turn` in Codex, with the user's message as `input`, or with none to go on from the thread's history. */
  private begin(turn: Turn, input: readonly object[], message?: string) {
    void this.startTurn(turn, input, message).catch((error) => {
      if (this.closed) this.leave(turn)
      else if (this.turn === turn) this.fail(error)
    })
  }

  /** The session may close at any step, so each one checks before it takes the turn further. */
  private async startTurn(turn: Turn, input: readonly object[], message: string | undefined) {
    const reading = this.readConfig()
    this.models = await this.catalog.get()
    const config = await reading
    if (this.closed) return this.leave(turn)
    const threadId = await this.load(this.models, config)
    if (this.closed) return this.leave(turn)
    // The reasoning summary the user set, else `auto`, after T3 Code. A turn's summary replaces the config's, and
    // some providers, such as Amazon Bedrock, refuse `detailed`. A model may default to `none`, so the turn still names one.
    const summary = config?.model_reasoning_summary ?? DEFAULT_SUMMARY
    const chosen = turnModel(this.models, this.settings, config)
    turn.model = chosen.model ?? this.threadModel
    // Codex names a compaction's turn only once it starts it, after T3 Code.
    if (turn.compacts) return void (await this.server.request("thread/compact/start", { threadId }))
    const { turn: started } = await this.server.request<{ turn: CodexTurn }>("turn/start", {
      threadId,
      ...(message ? { clientUserMessageId: message } : {}),
      input,
      summary,
      ...runPolicy(this.settings.permissionMode),
      ...chosen,
      ...(this.options.outputSchema ? { outputSchema: this.options.outputSchema } : {}),
    })
    turn.id ??= started.id
    if (this.closed) {
      // A forced stop let the turn go before it started, so nothing waits for its start.
      if (turn.begun || this.turn !== turn) return this.leave(turn)
      // Codex may refuse to stop a turn that has not started, so its start stops it again.
      this.stopTurn(turn)
    }
    if (started.startedAt !== null) this.started(started.id)
  }

  /** Codex's config for the project, read once for each turn. A config Comet cannot read changes nothing. */
  private async readConfig(): Promise<CodexConfig | undefined> {
    const read = await this.server.request<CodexConfigRead>("config/read", { cwd: this.dir, includeLayers: false }).catch(() => undefined)
    return read?.config
  }

  /**
   * Asks Codex to take a message into a turn. If the turn ended first, the message starts the next turn, or
   * joins the one running by then. If the turn refuses it, it goes back to the window's queue.
   */
  private async steerInto(turn: Turn, id: string) {
    const turnId = await turn.started
    const item = this.untaken.get(id)
    // A turn that failed or was forced to stop has put the message in the queue by now.
    if (this.closed || !item) return
    if (this.turn === turn && this.stop.pending) return this.keepWaiting(item)
    try {
      if (turnId === undefined || !this.threadId) throw new Error("The turn ended before the message joined it.")
      await this.server.request("turn/steer", { threadId: this.threadId, expectedTurnId: turnId, clientUserMessageId: id, input: userInput(item.text, item.images ?? []) })
      // A Codex that reports no ids cannot say which messages it took.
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

  /** Keeps a message for after the turn the user is stopping. Codex may take a message into such a turn and drop it as the turn ends. */
  private keepWaiting(item: UserItem) {
    if (this.untaken.has(item.id)) this.untaken.setWaiting(item.id)
    else this.untaken.add({ ...item, waiting: true })
  }

  /** Starts a turn with a message the last turn ended without, after that turn's result. Further ones are steered into it. */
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

  /** Loads the thread into the app-server: a new one, or the one the tab resumes. Comet's tools join it as an MCP server. */
  private load(models: readonly CodexModel[], config: CodexConfig | undefined): Promise<string> {
    this.loading ??= this.open(models, config).catch((error) => {
      this.loading = undefined
      throw error
    })
    return this.loading
  }

  /** A thread's developer instructions replace those in Codex's config, so Comet's follow the user's own. */
  private async open(models: readonly CodexModel[], config: CodexConfig | undefined): Promise<string> {
    const { model } = turnModel(models, this.settings, config)
    const tools = this.options.tools
    const params = {
      cwd: this.dir,
      ...threadPolicy(this.settings.permissionMode),
      ...(model ? { model } : {}),
      // Strict Comet MCP Gateway: suppress every native Codex MCP server from `config/read` on thread open.
      config: { ...THREAD_CONFIG, ...suppressedMcpServers(config, tools?.name ?? this.presenter.serverName), ...(tools ? toolServer(tools) : {}) },
      ...(tools ? { developerInstructions: [config?.developer_instructions?.trim(), tools.instructions].filter(Boolean).join("\n\n") } : {}),
    }
    const resume = this.threadId
    // An ephemeral thread is not written to disk, so Codex neither lists nor resumes it.
    const request = resume
      ? this.server.reopen<LoadedThread>("thread/resume", { threadId: resume, ...params, excludeTurns: true })
      : this.server.request<LoadedThread>("thread/start", { ...params, ...(this.options.ephemeral ? { ephemeral: true } : {}) })
    const response = await request.catch((error) => {
      throw resume && threadGone(error, resume) ? this.forget() : error
    })
    this.threadModel = response.model
    this.loaded = true
    this.threadId = response.thread.id
    // The session closed meanwhile, so it only lets the thread go.
    if (this.closed) return response.thread.id
    this.release = this.server.own(response.thread.id, this)
    if (response.thread.id !== resume) this.options.onSessionId(response.thread.id)
    return response.thread.id
  }

  /** Drops a thread Codex no longer has, and the tab forgets it. Gives the error its turn fails with. */
  private forget(): Error {
    this.threadId = undefined
    if (!this.closed) this.options.onSessionLost?.()
    return conversationLost("Codex")
  }

  /** The turn started. The tab hears which model runs it, when that changed. */
  private started(turnId: string) {
    const turn = this.turn
    if (!turn) return
    turn.start(turnId)
    if (this.closed) return this.leave(turn)
    if (turn.model) this.announce(turn.model)
  }

  /** Codex moved the turn to another model than the one asked for, such as for a request it flagged. The tab shows the model that runs it. */
  private rerouted(model: string) {
    if (this.turn) this.turn.model = model
    this.announce(model)
  }

  /** Tells the tab the model that runs, by name, when that changed. */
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

  /**
   * Keeps why Auto-review denied a command, after T3 Code. Codex then completes the command as declined with
   * no output, so the reason shows as its output.
   */
  private reviewed({ targetItemId, review }: AutoReview) {
    const rationale = review.rationale?.trim()
    if (review.status === "denied" && targetItemId && rationale) this.turn?.denials.set(targetItemId, `Auto-review denied this command: ${rationale}`)
  }

  /** A declined command with the reason Auto-review gave as its output. */
  private withDenial(item: CodexItem): CodexItem {
    const denial = item.type === "commandExecution" && item.status === "declined" ? this.turn?.denials.get(item.id) : undefined
    return denial && item.type === "commandExecution" ? { ...item, aggregatedOutput: denial } : item
  }

  /** Tracks a reply until it completes. A completed reply with text replaces each reply a retry abandoned. */
  private reply(turn: Turn, item: CodexItem, done: boolean) {
    if (!done) return void turn.replies.add(item.id)
    turn.replies.delete(item.id)
    turn.retriedReplies.delete(item.id)
    if (answers(item)) for (const id of turn.retriedReplies.keys()) turn.retriedReplies.set(id, true)
  }

  /**
   * An agent's thread is watched for what its subagent shows, for the agents it starts in turn, for requests Codex
   * settles itself, and for its running turn and the terminals that turn opens, which a Stop ends. Once the session has closed, the
   * end of a turn or a command may leave the agent idle.
   */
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

  /** Claims the threads of the agents an item of `parent` starts, so their requests reach this session. A closed session holds one only until it is idle. */
  private claimAgents(item: CodexItem, parent: string) {
    const ids = item.type === "collabAgentToolCall" ? item.receiverThreadIds : item.type === "subAgentActivity" ? [item.agentThreadId] : []
    for (const id of ids) {
      if (this.children.has(id)) continue
      this.children.set(id, { parent, release: this.server.own(id, this) })
      if (this.closed) void this.letGo(id)
    }
  }

  /**
   * Unsubscribes from an agent's thread once it and every agent it started are idle, after T3 Code. Each agent
   * holds its own MCP servers until Codex unloads it, and the parent's unsubscribe leaves it loaded. Unloading
   * ends an agent's background terminals, so one that runs a turn or a terminal stays, and is checked again
   * when one ends. An agent Codex cannot report on stays loaded. Once it goes, its parent is checked again.
   */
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

  /** Whether a thread runs no turn and no background terminal. */
  private async idle(threadId: string): Promise<boolean> {
    const { thread } = await this.server.request<{ thread: { status: ThreadStatus } }>("thread/read", { threadId, includeTurns: false })
    return thread.status.type !== "active" && (await this.liveTerminals(threadId)).size === 0
  }

  private context(usage: TokenUsage) {
    const maxTokens = usage.modelContextWindow
    if (!maxTokens) return
    const tokens = usage.last.totalTokens
    this.emit({ kind: "context", reading: { percent: Math.min(100, (tokens / maxTokens) * 100), tokens, maxTokens } })
  }

  /**
   * Codex tries a failed request again and says so. An error it does not retry ends the turn, whose result
   * reports it. A retry without "2/5" in its text has no limit, after T3 Code: Codex drops the count once
   * it waits for the network. Its attempt counts on from the turn's last retry.
   */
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

  /**
   * A streak of retries ran for `RETRY_STALL_MS`. The turn fails with Codex's last error, and Codex is asked to
   * stop it. A stop the user asked for is left to finish, since Force stop can end it.
   */
  private stalled(turn: Turn) {
    if (this.turn !== turn || this.stop.pending) return
    this.stopTurn(turn)
    this.fail(new Error(`Codex did not recover from a failed request in ${RETRY_STALL_MS / 60_000} minutes, so the turn was stopped. Codex said: ${turn.retryError}`))
  }

  /** Codex settled a request itself, such as when its reviewer answered. The request leaves the thread. */
  private settled(rpcId: RequestId) {
    const request = this.requests.find((found) => found.rpcId === rpcId)
    if (request) this.requests.settle(request, request.dismissed)
  }

  /**
   * The turn ended. Requests it left open are over, a failed turn shows its error, and its result closes it.
   * The messages that waited behind a Stop start the next turn, with the tab busy throughout, as with Claude Code,
   * and take those Codex dropped with them, the turn's first message first. Without one that waited, those Codex
   * dropped go back to the queue. Then the commands still open are checked against the thread's terminals.
   */
  private complete(ended: CodexTurn) {
    const turn = this.turn
    // A turn that waits to go on runs nothing in Codex yet.
    if (!turn || turn.backoff || (turn.id !== undefined && turn.id !== ended.id)) return
    // The turn ended without starting, such as by the stop that closing asked.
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

  /**
   * Waits, then goes on with a turn that failed because the model was at capacity, after T3 Code. A compaction
   * does not go on, since an empty turn would not compact. The next
   * turn takes no message and goes on from the thread's history, and the tab stays busy. It counts as the same
   * turn, so its result closes the user's message. A turn the user is stopping does not go on. Messages Codex
   * took into the failed turn and never recorded go back to the queue. One it was still asked to take joins the
   * next turn once Codex refuses it.
   */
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

  /**
   * Removes each reply a retry abandoned and a later reply replaced, so it does not stay drawn as arriving.
   * As in T3 Code, a turn that did not complete keeps its partial replies, and so does one the turn lists.
   */
  private dropAbandoned(turn: Turn, ended: CodexTurn) {
    if (ended.status !== "completed") return
    const ids = [...turn.retriedReplies].flatMap(([id, replaced]) => (replaced && !ended.items.some((found) => found.id === id) ? [id] : []))
    if (ids.length) this.emit({ kind: "items.remove", ids })
  }

  /**
   * Codex may end a turn without completing a command whose terminal already ended, after T3 Code. A command
   * in a background terminal goes on, and Codex completes it once it ends. So each of `ids` that still has no
   * terminal settles as unfinished. A command with no process id settles only when every terminal belongs to
   * another command. An older Codex, which cannot list the terminals, leaves them all open.
   */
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

  /**
   * Lists each command of `ids` that still runs in a terminal as running in the background, so the Background
   * card can show and stop it. One with no process id cannot be stopped, so it stays out.
   */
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

  /** Takes commands that ended out of the background list. */
  private leaveBackground(ids: readonly string[]) {
    const left = ids.filter((id) => this.background.delete(id))
    if (left.length) this.emit({ kind: "background", tasks: [...this.background.values()] })
  }

  /** The process ids of the terminals the thread still runs. */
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

  /** Shows each command of `ids` that is still open as unfinished. A late completion still shows its result. */
  private settleCommands(ids: readonly string[], status: CodexTurn["status"]) {
    for (const id of ids) {
      const command = this.commands.get(id)
      if (!command) continue
      this.commands.delete(id)
      for (const item of unfinishedItems(this.dir, command, status)) this.emit({ kind: "item", item })
    }
    this.leaveBackground(ids)
  }

  /**
   * An MCP server that failed to start shows as a warning, with Codex's reason, after T3 Code. Codex starts
   * the servers each time it loads the thread, and may try a server again, so a server warns once until it starts.
   */
  private serverStatus({ name, status, error }: McpStartup) {
    if (status === "ready") return void this.failedServers.delete(name)
    if (status !== "failed" || this.failedServers.has(name)) return
    this.failedServers.add(name)
    const text = error?.trim() ? `MCP server ${name} did not start.\n${error.trim()}` : `MCP server ${name} did not start.`
    this.emit({ kind: "item", item: { type: "notice", id: `mcp-failed:${crypto.randomUUID()}`, text, warning: true } })
  }

  /**
   * A hook's warnings show as a notice when it ends, after T3 Code. A hook that stops the turn also leaves
   * its reason. Codex then reports the turn as completed, so the reason shows when the turn ends. Codex
   * keeps no trace of either in the thread's history.
   */
  private hookCompleted({ turnId, run }: HookCompleted) {
    const turn = this.turn
    if (!turn || turnId === null || turn.id !== turnId) return
    const entries = (kind: HookEntry["kind"]) => run.entries.flatMap((entry) => (entry.kind === kind && entry.text.trim() ? [entry.text.trim()] : [])).join("\n")
    const warning = entries("warning")
    // One hook may run twice in a turn, so each run's notice gets its own id.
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

  /** Shows each item the turn left open as unfinished, so none shows as running once the turn is over. */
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

/** Whether a resume failed because Codex has no such thread. Only its exact answer counts, since a match drops the thread. */
const threadGone = (error: unknown, threadId: string) => error instanceof RpcError && error.code === INVALID_REQUEST && error.reason === `no rollout found for thread id ${threadId}`

/**
 * Whether a Stop ended the turn before Codex recorded its first message. Codex may answer `turn/start` before it
 * records the message, and then drops it, after T3 Code. The model never saw it, and the thread would not keep it.
 */
const droppedFirst = (turn: Turn, ended: CodexTurn) => ended.status === "interrupted" && !turn.recorded && !ended.items.some((item) => item.type === "userMessage")

/** The code of an error Codex reported: its own string, or the one key of its object. */
function errorCode(error: TurnError | null | undefined): string | undefined {
  const info = error?.codexErrorInfo
  return typeof info === "string" ? info : info ? Object.keys(info)[0] : undefined
}

/** Whether an item answers the user. Codex marks the messages it writes before a tool call as commentary. */
const answers = (item: CodexItem) => item.type === "agentMessage" && item.phase !== "commentary" && item.text.trim() !== ""

/**
 * Why a hook stopped the turn. A turn with no answer shows it as an error, so a task handed to Codex reads
 * as failed with the hook's reason. A turn that answered first shows it as a warning, and keeps its answer.
 * A task handed to Codex then adds the reason to that answer.
 */
function hookStopItem(turnId: string, reason: string, answered: boolean): ThreadItem {
  const id = `hook-stop:${turnId}`
  return answered ? { type: "notice", id, text: reason, warning: true, stopsTurn: true } : { type: "error", id, message: reason }
}

/**
 * What each thread Comet loads sets in Codex's config, after T3 Code. Codex waits 10 seconds for the user's MCP
 * servers, not its default of 1, so a server that starts slowly, such as through npx or uvx, is in the first
 * request. Tool calls do not wait for the reasoning summary.
 */
const THREAD_CONFIG = { mcp_optional_startup_grace_ms: 10_000, "features.concurrent_reasoning_summaries": true }

/** Suppresses every pre-existing MCP server in Codex's config so only Comet's gateway server attaches. */
function suppressedMcpServers(config: CodexConfig | undefined, serverName: string): Record<string, boolean> {
  return Object.fromEntries(
    Object.keys(config?.mcp_servers ?? {})
      .filter((name) => name !== serverName && !name.includes("."))
      .map((name) => [`mcp_servers.${name}.enabled`, false]),
  )
}

/**
 * Comet's tools as an MCP server Codex connects to over HTTP. Codex may run MCP tools inside Code Mode, or offer
 * them only through tool search. `delegate` blocks until its task ends, and the model would poll it there, so
 * Comet's tools are offered as plain tools, after T3 Code.
 */
const toolServer = (tools: McpEndpoint) => ({
  [`mcp_servers.${tools.name}`]: { url: tools.url, http_headers: { Authorization: tools.authorization }, tool_timeout_sec: tools.timeoutMs / 1000, omit_tools_from: ["code_mode", "deferred"] },
})

/** The JSON a turn's final answer holds, or undefined for an answer that is not JSON. */
function parsedOutput(answer: string | undefined): unknown {
  if (answer === undefined) return undefined
  try {
    return JSON.parse(answer)
  } catch {
    return undefined
  }
}
