import { isCompactCommand, isSlashCommand, DEFAULT_MODEL, PERMISSION_MODES, type ImageAttachment, type PermissionAnswer, type PermissionMode, type RunSettings, type ThreadItem } from "@comet/protocol"
import { NULL_PRESENTER, type DriverSession, type CometToolPresenter, type DriverHost, type Emit, type McpEndpoint, type DriverSessionConfig } from "../../engine/driver"
import { RpcError } from "../../platform/json-rpc"
import type { Process } from "../../platform/process"
import { RequestBroker, type OpenRequest } from "../../engine/requests"
import { SteerBuffer } from "../../engine/steers"
import { Stop } from "../../engine/stopping"
import { conversationLost, errorItem, resultId, selfStartedItem, userItem } from "../../engine/turn-items"
import { AfterPrompt, isOutput, opensTurn, type BackgroundWork } from "./after-prompt"
import { childrenAtWork, readChildren, readChildTranscript, startsChildren, type ChildSnapshot, type ChildTranscriptState } from "./children"
import { choices, currentName, modelOption, thoughtOption } from "./config-options"
import { AcpConnection, StartTimeout, type ConnectOptions, type SessionParams } from "./connection"
import type { ModelCache } from "./models"
import { modeId, resolvedMode, type ResolvedMode } from "./modes"
import { antigravityTools, isCometTool } from "./normalize"
import { pendingReply } from "./pending-reply"
import { CANCELLED, permissionItem, permissionResponse, questionItem, questionResponse } from "./permissions"
import { promptContent } from "./prompt"
import { watchCompaction, watchPrompt, watchReply, type CompactionCheck, type PromptCheck, type PromptFailure } from "./prompt-outcome"
import {
  AUTH_REQUIRED,
  type ConfigOption,
  type ElicitationRequest,
  type ElicitationResponse,
  type InitializeResult,
  type McpServer,
  type PermissionRequest,
  type PermissionResponse,
  type SessionNotification,
  type StopReason,
  type ToolCall,
} from "./protocol"
import { readForm, type FormQuestions } from "./questions"
import { launchAntigravity, SIGN_IN_PROBLEM } from "./runtime"
import { removeSessionFiles } from "./session-files"
import { signInLink } from "./sign-in-link"
import { PromptSilence, type SilenceWatch } from "./silence"
import type { ToolReader } from "./tools"
import { AntigravitySubagents } from "./subagents"
import { UpdateMapper } from "./updates"

/** How an Antigravity (ACP) session behaves, with optional test overrides for process launch, checks, and silence limits. */
export interface AntigravityHooks {
  launch(dir: string): Process
  readonly connect: ConnectOptions
  loaded?(process: Process): Promise<void>
  modeId(mode: PermissionMode): string
  resolveMode?(mode: PermissionMode): ResolvedMode
  readonly tools: ToolReader
  instructionsMeta?(agent: InitializeResult, instructions: string): Readonly<Record<string, unknown>> | undefined
  isQuestion?(request: PermissionRequest): boolean
  readForm?(request: ElicitationRequest): FormQuestions | undefined
  isCometTool?(request: PermissionRequest, tools?: McpEndpoint): boolean
  sessionGone?(error: RpcError, sessionId: string): boolean
  needsSignIn?(line: string): boolean
  watchPrompt?(sessionId: string, turn?: PromptCheck): PromptCheck | undefined
  watchCompaction?(sessionId: string): CompactionCheck | undefined
  readonly silence?: SilenceWatch
  readonly background?: BackgroundWork
  signedOut(): string
  learn(options: readonly ConfigOption[], opened: boolean): void
  learnModes?(modes: readonly string[]): void
  readonly readChildren?: (sessionId: string) => readonly ChildSnapshot[] | undefined
  readonly readChildTranscript?: (childId: string, state: ChildTranscriptState) => { readonly items: readonly ThreadItem[]; readonly model?: string }
  readonly childPollMs?: number
}

const SIGN_IN_TO_SEND = "Sign in to Antigravity in Settings, then send again."
const PERSONAL_GOOGLE_AUTH = "oauth-personal"
const QUESTION_PREFIX = "interaction_"
const SCHEDULE_TITLES = new Set(["Run schedule", "Running schedule"])
const SILENCE_LIMIT_MS = 15 * 60_000
const SESSION_NOT_FOUND = -32002

const runsDaemon = (call: ToolCall) => !!call.rawInput && typeof call.rawInput === "object" && (call.rawInput as Record<string, unknown>).IsDaemon === true

/** What Antigravity does after its prompt answers: background commands, scheduled wakes, queued replies, and subagents. */
export const antigravityBackground: BackgroundWork = {
  outlivesPrompt: (call) => SCHEDULE_TITLES.has(call.title ?? "") || (call.kind === "execute" && !runsDaemon(call)),
  endsReply: (update) => update.sessionUpdate === "usage_update",
  pendingReply,
  startsChildren,
  childrenAtWork,
}

function appendsSystemPrompt(agent: InitializeResult): boolean {
  const own = agent.agentCapabilities?._meta?.antigravity as { systemPrompt?: { append?: unknown } } | undefined
  return own?.systemPrompt?.append === true
}

/** Antigravity's production hooks wired against Engine's DriverHost and cached models. */
export function antigravityHooks(host: DriverHost, models: ModelCache): AntigravityHooks {
  return {
    launch: (dir) => launchAntigravity(dir),
    connect: { clientInfo: { name: "comet", version: host.coreVersion }, authMethod: PERSONAL_GOOGLE_AUTH },
    modeId: (mode) => modeId(mode, models.modes()),
    resolveMode: (mode) => resolvedMode(mode, models.modes()),
    tools: antigravityTools,
    instructionsMeta: (agent, append) => (appendsSystemPrompt(agent) ? { antigravity: { systemPrompt: { append } } } : undefined),
    isQuestion: (request) => request.toolCall.toolCallId.startsWith(QUESTION_PREFIX),
    readForm,
    isCometTool: (request, tools) => !!tools && isCometTool(request.toolCall, tools.name, tools.autoApprovedTools),
    // agy 1.5.20 answers a load this way. Its answer to a resume reads the same for a log it cannot read.
    sessionGone: (error, sessionId) => error.code === SESSION_NOT_FOUND && error.reason === `Session not found: ${sessionId}`,
    needsSignIn: (line) => signInLink(line) !== undefined,
    watchPrompt,
    watchCompaction,
    silence: { limitMs: SILENCE_LIMIT_MS, watchReply },
    background: antigravityBackground,
    signedOut() {
      host.publish({ state: "signed-out", problem: SIGN_IN_PROBLEM })
      return SIGN_IN_TO_SEND
    },
    learn: (options, opened) => host.publish({ models: models.learn(options, opened) }),
    learnModes: (modes) => host.publish({ models: models.learnModes(modes) }),
    readChildren,
    readChildTranscript,
  }
}

/** Stop reasons that mean the turn did not finish its work, with the sentence that tells the user why. A hook's check may word one. */
const UNFINISHED_STOPS: Partial<Record<StopReason, string>> = {
  refusal: "The agent refused this request. Its next turn won't include this message or its reply.",
  max_tokens: "The agent stopped because its reply reached the output token limit.",
  max_turn_requests: "The agent stopped because it reached its request limit for this turn.",
}

/**
 * How long a prompt that answered `cancelled`, with no stop asked, waits for the agent to exit. An agent
 * that shuts down may answer so just before its process ends, after T3 Code.
 */
export const CANCEL_EXIT_GRACE_MS = 3_000

/** The opener of a turn the agent started itself. */
const SELF_STARTED = "The agent started a turn on its own."
const isCompactPrompt = (text: string, images: readonly ImageAttachment[]) => !images.length && isCompactCommand(text)

/** A running agent process with its session open. */
interface Live {
  readonly connection: AcpConnection
  readonly sessionId: string
  mode?: string
}

type UserItem = Extract<ThreadItem, { type: "user" }>

/** A turn, from its message until its result. */
interface Turn {
  readonly id: string
  readonly start: number
  /** Set while the turn's latest prompt waits for its answer. A turn the agent started itself has no prompt until a steer sends one. */
  prompting: boolean
  /** How many prompts the turn sent. Each steer sends one, and only the latest prompt's answer ends the turn. */
  prompts: number
  /** The steered messages the agent has not taken yet. */
  readonly steers: SteerBuffer
  /** Set once the reply that ran when the waiting steers were sent has ended. The agent's next output answers them. */
  steersDue: boolean
  /** Set once the turn went on after an error that may pass. A second one fails it. */
  resumed?: boolean
  /** What keeps the turn open after its prompt, for an agent that works past it. */
  readonly after?: AfterPrompt
  /** Ends the turn once its prompt has been silent for too long, for an agent that may never answer it. */
  silence?: PromptSilence
  /** Checks the turn once it ends: from its first prompt on, or from where its prompt answered while work went on. */
  check?: PromptCheck
  /** Whether this turn's prompt asked the agent to compact the context (`/compact`). */
  readonly compacts: boolean
  /** The id of a Comet-tracked compaction item emitted while a `/compact` turn runs. */
  compactionId?: string
  /** Context tokens recorded when the speculative `/compact` started, preserved on stop or failure. */
  compactionPreTokens?: number
  /** Set once the agent reported an ACP `compaction_update` during this turn. */
  acpCompaction: boolean
  /** Set once the agent produced reply text, thoughts, or tool calls during this turn. */
  producedOutput: boolean
  /** Checks the session log at turn end for a finished `CHECKPOINT` step. */
  compactionCheck?: CompactionCheck
  /** Set while the turn waits for the agent to exit, after a `cancelled` nobody asked for. */
  exitWait?: ReturnType<typeof setTimeout>
}

/** A request waiting for the user, with what each kind of answer replies to the agent. */
interface AcpRequest extends OpenRequest<unknown> {
  /** The reply to an answer to a permission. */
  readonly permit?: (answer: PermissionAnswer) => PermissionResponse
  /** The reply to answers to questions, or to their dismissal. */
  readonly reply?: (answers: Readonly<Record<string, string>> | undefined) => unknown
  /** The reply once nobody can answer it, such as when the turn stops. */
  readonly cancelled: unknown
}

/** The replies to a form the user dismissed, and to one Comet cannot ask. */
const FORM_CANCELLED: ElicitationResponse = { action: "cancel" }
const FORM_DECLINED: ElicitationResponse = { action: "decline" }

/**
 * One conversation with an ACP agent. ACP runs one agent process per connection, so each
 * session starts its own process on its first message and ends it on close. A process that ends between
 * turns is started again by the next message, which resumes the session.
 */
export class AntigravitySession implements DriverSession {
  private readonly emit: Emit
  private readonly mapper: UpdateMapper
  private readonly stop: Stop
  private readonly requests: RequestBroker<unknown, AcpRequest>
  private readonly subagents: AntigravitySubagents
  private settings: RunSettings
  /** The session's settings as the agent last reported them. */
  private configOptions: readonly ConfigOption[] = []
  private sessionId?: string
  /** The process of the latest start. */
  private process?: Process
  private starting?: Promise<Live>
  private live?: Live
  private turn?: Turn
  /** For an agent that works past its prompt: checks the turn it may start itself, read when the last turn ended. */
  private nextCheck?: PromptCheck
  /** Set for a new session until a prompt, or the session's setup, has carried the tools' instructions. */
  private instruct: boolean
  /** Set when `session/new` or `session/resume` carried tool instructions via `_meta` (survives compaction). */
  private metaInstructed = false
  /** Lowercased slash command names the agent advertised via `available_commands_update`. */
  private commands?: ReadonlySet<string>
  /** Set when the agent printed that it waits for a sign-in, until the turn has failed with it. */
  private signInNeeded = false
  private closed = false
  private defaultModel?: string
  private readonly defaultEfforts = new Map<string, string>()
  private applying?: Promise<void>
  private applyDirty = false

  constructor(
    private readonly dir: string,
    emit: Emit,
    private readonly options: DriverSessionConfig,
    private readonly hooks: AntigravityHooks,
    presenter: CometToolPresenter = NULL_PRESENTER,
  ) {
    this.emit = emit
    this.mapper = new UpdateMapper(dir, hooks.tools, presenter)
    this.stop = new Stop(this.emit)
    this.requests = new RequestBroker(this.emit)
    this.subagents = new AntigravitySubagents(
      this.emit,
      (id) => this.hooks.readChildren?.(id),
      (id, state) => this.hooks.readChildTranscript?.(id, state) ?? { items: [] },
      hooks.childPollMs,
    )
    this.sessionId = options.resume
    this.settings = options.settings
    this.instruct = !options.resume && !!options.tools
  }

  get busy() {
    return this.turn !== undefined
  }

  /**
   * Whether the running turn takes no steer now. It takes one only while it waits on the model or on work past
   * its prompt, as T3 Code steers: not while a request waits for the user, a stop or an exit is under way, or the
   * agent has not started.
   */
  get refusesSteers() {
    const turn = this.turn
    return !!turn && (!this.live || this.requests.waiting || this.stop.pending || turn.exitWait !== undefined)
  }

  send(text: string, images: readonly ImageAttachment[] = []) {
    if (this.closed) return
    const turn = this.open(crypto.randomUUID(), true, isCompactPrompt(text, images))
    this.emit({ kind: "item", item: userItem(turn.id, text, images) })
    this.turn = turn
    this.emit({ kind: "status", busy: true })
    void this.run(turn, text, images)
  }

  /**
   * Sends a message into the running turn as another prompt, for an agent that reads one sent mid-turn as a
   * steer, as agy 1.5 does after T3 Code. It answers the running prompt and goes on under the new one, and
   * leaves its commands and subagents running. It finishes the model call under way first, so the message
   * waits until the agent's next reply. A turn that ends before the agent took it hands it back to the queue.
   */
  steer(text: string, images: readonly ImageAttachment[] = []) {
    if (this.closed) return
    const turn = this.turn
    const live = this.live
    if (!turn || !live) return this.send(text, images)
    const item: UserItem = { ...userItem(crypto.randomUUID(), text, images, true), waiting: true }
    turn.steers.add(item)
    // With no reply under way, what the agent writes next answers the steer, so it starts below the steer.
    if (!(turn.after?.replying ?? true)) this.steersDue(turn)
    void this.prompt(turn, live, text, images)
  }

  /**
   * Asks the agent to cancel the turn. Its prompt then answers, and the turn ends as stopped. A turn that
   * went on after its prompt has no prompt to answer, so it ends as stopped once the agent is quiet. A turn
   * whose agent is still starting has no session to cancel, so its process ends, and the turn ends as stopped.
   */
  async interrupt() {
    const turn = this.turn
    if (!turn || !this.stop.begin()) return
    // ACP asks the client to answer every open request as cancelled.
    this.cancelRequests()
    if (this.live) this.live.connection.cancel(this.live.sessionId)
    else if (turn.prompting) this.process?.close()
    this.wait(turn)
  }

  /** Ends a turn the agent did not stop when asked, as stopped. The window then closes the session, which ends the process. */
  forceStop(): boolean {
    if (!this.stop.pending || !this.turn) return false
    this.cancelRequests()
    this.endTurn(this.turn, { isError: false, stopped: true })
    return true
  }

  async configure(settings: RunSettings) {
    this.settings = settings
    this.applyDirty = true
    if (this.live) await this.syncSettings(this.live)
  }

  answerPermission(requestId: string, answer: PermissionAnswer) {
    const open = this.requests.get(requestId)
    if (open?.item.type !== "permission" || !open.permit) return
    this.requests.settle(open, open.permit(answer))
    // Cancel also stops the turn, as it does for every agent.
    if (answer === "cancel") void this.interrupt()
    else this.answered()
  }

  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined) {
    const open = this.requests.get(requestId)
    if (open?.item.type !== "question" || !open.reply) return
    this.requests.settle(open, open.reply(answers))
    this.answered()
  }

  close() {
    if (this.closed) return
    this.closed = true
    const ephemeralId = this.options.ephemeral ? this.sessionId : undefined
    const exited = this.process?.exited
    if (this.turn) this.giveBackSteers(this.turn)
    this.stop.clear()
    this.turn?.after?.clear()
    this.turn?.silence?.clear()
    clearTimeout(this.turn?.exitWait)
    this.turn = undefined
    this.cancelRequests()
    this.subagents.stopRunning()
    this.process?.close()
    if (ephemeralId) void Promise.resolve(exited).then(() => removeSessionFiles(ephemeralId)).catch(() => undefined)
  }

  /** A new turn. For an agent that works past its prompt, the turn follows that work. */
  private open(id: string, prompting: boolean, compacts = false): Turn {
    const work = this.hooks.background
    return {
      id,
      start: Date.now(),
      prompting,
      prompts: 0,
      compacts,
      acpCompaction: false,
      producedOutput: false,
      steers: new SteerBuffer(this.emit, this.options.onUnsent),
      steersDue: false,
      ...(work ? { after: new AfterPrompt(work, (callId) => this.mapper.call(callId), () => this.live?.sessionId) } : {}),
    }
  }

  /** Opens a turn the agent started itself, such as when a command it ran past its prompt ended. */
  private selfStart() {
    const opener = selfStartedItem(crypto.randomUUID(), SELF_STARTED, Date.now())
    const turn = this.open(opener.id, false)
    if (this.nextCheck) turn.check = this.nextCheck
    this.emit({ kind: "item", item: opener })
    this.turn = turn
    this.emit({ kind: "status", busy: true })
  }

  private async run(turn: Turn, text: string, images: readonly ImageAttachment[]) {
    let live: Live
    try {
      live = await this.connect()
    } catch (error) {
      if (this.closed) return
      // A stop while the agent started ended its process, so the start failed because of the stop.
      if (this.stop.pending) return this.finish(turn, "cancelled", turn.prompts)
      return this.fail(turn, error instanceof StartTimeout ? new Error(`${error.message} The next message starts it again.`) : error)
    }
    if (this.closed) return
    // A stop asked as the start finished cancels the turn before its prompt.
    if (this.stop.pending) return this.finish(turn, "cancelled", turn.prompts)
    await this.prompt(turn, live, text, images)
  }

  /**
   * Sends a prompt of the turn: its message, or a steer. A steer's prompt is checked from the turn's first
   * prompt, or from where work past a prompt began. An answer a later prompt superseded is left alone.
   */
  private async prompt(turn: Turn, live: Live, text: string, images: readonly ImageAttachment[]) {
    const prompt = ++turn.prompts
    turn.prompting = true
    turn.after?.clear()
    turn.check ??= this.hooks.watchPrompt?.(live.sessionId)
    turn.compactionCheck ??= this.hooks.watchCompaction?.(live.sessionId)
    if (turn.compacts && !turn.compactionId && !turn.acpCompaction && this.commands?.has("compact")) this.beginCompaction(turn)
    this.watchSilence(turn, live)
    try {
      this.finish(turn, await live.connection.prompt(live.sessionId, this.content(text, images)), prompt)
    } catch (error) {
      if (prompt === turn.prompts) this.fail(turn, error)
    }
  }

  /** A prompt that goes silent for too long ends its turn, for an agent that may never answer one. */
  private watchSilence(turn: Turn, live: Live) {
    const { silence } = this.hooks
    if (!silence) return
    turn.silence?.clear()
    const replied = silence.watchReply(live.sessionId)
    turn.silence = new PromptSilence(silence.limitMs, (id) => this.mapper.call(id), () => this.requests.waiting, () => this.silent(turn, live, silence.limitMs, replied))
    turn.silence.restart()
  }

  /**
   * The agent never answered a prompt and went silent, after T3 Code. Its process ends, since it may still hold
   * the prompt. A reply it had finished completes the turn. A stop the user asked for is left to Force stop.
   */
  private silent(turn: Turn, live: Live, limitMs: number, replied: () => boolean) {
    if (this.turn !== turn || this.stop.pending) return
    live.connection.close()
    const failure = turn.check?.()
    for (const event of this.mapper.endTools("failed")) this.emit(event)
    // A finished reply to the latest prompt answered its steers.
    const finished = replied()
    if (finished) this.takeSteers(turn)
    this.conclude(turn, false, failure, finished ? undefined : `The agent sent nothing for ${limitMs / 60_000} minutes, so Comet stopped it. The next message starts it again.`)
  }

  /** The tools' instructions go with the first message of a new session that can carry them. */
  private content(text: string, images: readonly ImageAttachment[]) {
    // A slash command must stay at the start of the prompt for the agent to run it, as T3 Code found.
    const instructions = this.instruct && !isSlashCommand(text) ? this.options.tools?.instructions : undefined
    if (instructions) this.instruct = false
    return promptContent(text, images, instructions)
  }

  /** The live session, started once however many messages wait for it. A failed start is tried again by the next message. */
  private connect(): Promise<Live> {
    this.starting ??= this.start().catch((error) => {
      this.starting = undefined
      throw error
    })
    return this.starting
  }

  private async start(): Promise<Live> {
    const process = this.hooks.launch(this.dir)
    this.process = process
    let replaying = false
    /** Set once the process ended, so a start that outlived it fails as it did. */
    let gone: Error | undefined
    const connection = await AcpConnection.open(
      process,
      {
        // What a load replays is in the thread already.
        update: (notification) => void (replaying || this.update(notification)),
        permission: this.ask,
        ...(this.hooks.readForm ? { elicit: this.elicit } : {}),
        closed: (error) => {
          gone = error
          this.ended(process, error)
        },
        stray: (line) => {
          // The agent waits for a browser sign-in it cannot finish in a session, so the turn fails instead.
          if (!this.hooks.needsSignIn?.(line)) return
          this.signInNeeded = true
          process.close()
        },
      },
      this.hooks.connect,
    )
    try {
      if (this.closed) throw new Error("The session was closed.")
      const tools = this.options.tools
      const meta = tools && this.hooks.instructionsMeta?.(connection.agent, tools.instructions)
      const params: SessionParams = { cwd: this.dir, mcpServers: toolServers(tools), ...(meta ? { _meta: meta } : {}) }
      const opened = !this.sessionId
      const resume = this.sessionId
      const setup = await (resume ? connection.resumeSession(resume, params) : connection.newSession(params)).catch(async (error) => {
        replaying = true
        throw resume && (await this.sessionGone(connection, resume, params, error)) ? this.forget() : error
      })
      if (this.closed) throw new Error("The session was closed.")
      if (!this.sessionId) {
        if (!setup.sessionId) throw new Error("The agent opened a session without an id.")
        this.sessionId = setup.sessionId
        this.options.onSessionId(setup.sessionId)
      }
      // The setup gave the instructions, so no message carries them.
      if (meta) {
        this.instruct = false
        this.metaInstructed = true
      }
      const live: Live = { connection, sessionId: this.sessionId, ...(setup.modes ? { mode: setup.modes.currentModeId } : {}) }
      this.take(setup.configOptions ?? [], opened)
      const modes = setup.modes?.availableModes
      if (modes) this.hooks.learnModes?.(modes.map((mode) => mode.id))
      await this.syncSettings(live)
      await this.hooks.loaded?.(process)
      if (this.closed || gone) throw gone ?? new Error("The session was closed.")
      this.live = live
      return live
    } catch (error) {
      connection.close()
      throw error
    }
  }

  /**
   * Whether a resume failed because the agent no longer has the session. An agent may not say why a resume
   * failed. A load does, and the connection closes either way, so what the load opened goes with it.
   */
  private async sessionGone(connection: AcpConnection, sessionId: string, params: SessionParams, refused: unknown): Promise<boolean> {
    const gone = (error: unknown) => error instanceof RpcError && !!this.hooks.sessionGone?.(error, sessionId)
    if (!this.hooks.sessionGone || !(refused instanceof RpcError) || refused.code === AUTH_REQUIRED) return false
    return gone(refused) || connection.loadSession(sessionId, params).then(() => false, gone)
  }

  /** Drops a session the agent no longer has, and the tab forgets it. Gives the error its turn fails with. */
  private forget(): Error {
    this.sessionId = undefined
    this.instruct = !!this.options.tools
    this.metaInstructed = false
    this.options.onSessionLost?.()
    return conversationLost("The agent")
  }

  /**
   * The process ended. Requests it made can no longer be answered, and the next message starts it again.
   * A turn with an open prompt fails as its prompt does. One that went on after its prompt fails here.
   */
  private ended(process: Process, error: Error) {
    if (this.process !== process) return
    this.live = undefined
    this.starting = undefined
    this.commands = undefined
    this.metaInstructed = false
    this.cancelRequests()
    this.subagents.stopRunning()
    if (this.turn && !this.turn.prompting) this.fail(this.turn, error)
  }

  /** Serializes settings application so configure() calls arriving mid-start or mid-apply never get lost. */
  private syncSettings(live: Live): Promise<void> {
    this.applyDirty = true
    if (this.applying) return this.applying
    this.applying = (async () => {
      while (this.applyDirty && !this.closed) {
        this.applyDirty = false
        await this.apply(live)
      }
    })().finally(() => {
      this.applying = undefined
    })
    return this.applying
  }

  /** Puts the session in the tab's mode, model and thinking level, where they differ from what it runs. */
  private async apply(live: Live) {
    const askedMode = this.settings.permissionMode
    const resolved = this.hooks.resolveMode ? this.hooks.resolveMode(askedMode) : { mode: askedMode, id: this.hooks.modeId(askedMode), fellBack: false }
    if (resolved.fellBack) {
      this.settings = { ...this.settings, permissionMode: resolved.mode }
      this.emit({
        kind: "item",
        item: {
          type: "notice",
          id: `mode:${crypto.randomUUID()}`,
          text: `Antigravity does not support ${askedMode} mode on this account, so Comet switched this thread to ${resolved.mode}.`,
          warning: true,
        },
      })
      this.options.onModeChanged?.(resolved.mode)
    }
    if (resolved.id !== live.mode) {
      await live.connection.setMode(live.sessionId, resolved.id)
      live.mode = resolved.id
    }
    // A model the agent no longer offers, such as one it retired, leaves the session on its default.
    const model = modelOption(this.configOptions)
    const wanted = this.settings.model === DEFAULT_MODEL ? this.defaultModel : this.settings.model
    if (model && wanted && model.currentValue !== wanted && choices(model).some((choice) => choice.value === wanted)) {
      await this.setOption(live, model.id, wanted)
    }
    // The thinking levels are the chosen model's, so they are read after the model is set.
    const thought = thoughtOption(this.configOptions)
    const activeModel = modelOption(this.configOptions)?.currentValue
    const effort = this.settings.effort ?? (typeof activeModel === "string" ? this.defaultEfforts.get(activeModel) : undefined)
    if (thought && effort && thought.currentValue !== effort && choices(thought).some((choice) => choice.value === effort)) {
      await this.setOption(live, thought.id, effort)
    }
  }

  private async setOption(live: Live, configId: string, value: string) {
    const options = await live.connection.setConfigOption(live.sessionId, configId, value)
    if (options) this.take(options)
  }

  /** Keeps the session's settings as the agent reports them, and names the model that runs. */
  private take(options: readonly ConfigOption[], opened = false) {
    this.configOptions = options
    this.hooks.learn(options, opened)
    const model = modelOption(options)
    const thought = thoughtOption(options)
    if (model && typeof model.currentValue === "string") {
      if (opened || this.defaultModel === undefined) this.defaultModel = model.currentValue
      if (thought && typeof thought.currentValue === "string" && (opened || !this.defaultEfforts.has(model.currentValue))) {
        this.defaultEfforts.set(model.currentValue, thought.currentValue)
      }
    }
    const name = model && currentName(model)
    if (name) this.emit({ kind: "init", model: name })
  }

  /**
   * The agent switched its mode by itself. The tab takes Comet's mode that maps to it. A mode Comet does not
   * offer leaves the tab's, which the next change of settings puts back.
   */
  private modeChanged(modeId: string) {
    if (!this.live) return
    this.live.mode = modeId
    if (this.hooks.modeId(this.settings.permissionMode) === modeId) return
    const mode = PERMISSION_MODES.find((mode) => this.hooks.modeId(mode) === modeId)
    if (mode) {
      this.settings = { ...this.settings, permissionMode: mode }
      this.options.onModeChanged?.(mode)
    }
  }

  private update = ({ update }: SessionNotification) => {
    if (this.closed) return
    if (update.sessionUpdate === "config_option_update") return this.take(update.configOptions)
    if (update.sessionUpdate === "current_mode_update") return this.modeChanged(update.currentModeId)
    // Comet serves skills from its unified SkillsRegistry, but tracks advertised ACP commands so it knows when /compact is supported.
    if (update.sessionUpdate === "available_commands_update") {
      this.commands = new Set(update.availableCommands.map((command) => command.name.trim().toLowerCase()))
      if (this.live && this.turn?.compacts && this.turn.prompting && !this.turn.compactionId && !this.turn.acpCompaction && this.commands.has("compact")) {
        this.beginCompaction(this.turn)
      }
      return
    }
    if (update.sessionUpdate === "compaction_update" || update.sessionUpdate === "compaction_summary_chunk") {
      if (this.turn) {
        this.turn.acpCompaction = true
        // Replace any speculative running /compact item with the agent's own ACP compaction item.
        if (this.turn.compactionId) {
          this.emit({ kind: "items.remove", ids: [this.turn.compactionId] })
          this.turn.compactionId = undefined
        }
      }
      if (update.sessionUpdate === "compaction_update" && update.status === "completed") this.noteCompacted()
    }
    if (!this.turn && this.hooks.background && opensTurn(update)) this.selfStart()
    const events = this.mapper.map(update, Date.now())
    for (const event of events) this.emit(event)
    if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && this.live) {
      const call = this.mapper.call(update.toolCallId)
      if (call) this.subagents.onToolCall(call, this.live.sessionId)
    }
    const turn = this.turn
    if (!turn) return
    if (isOutput(update)) turn.producedOutput = true
    turn.after?.take(update)
    const endsReply = this.hooks.background?.endsReply(update)
    if (endsReply && !turn.prompting) this.mapper.endReply()
    if (!turn.steers.empty) {
      if (endsReply && !turn.steersDue) this.lowerSteers(turn)
      if (endsReply) this.steersDue(turn)
      else if (isOutput(update) && turn.steersDue) this.takeSteers(turn)
    }
    if (turn.prompting) turn.silence?.take(update)
    this.wait(turn)
  }

  /** The reply that ran when the waiting steers were sent has ended. What the agent writes next answers them, so it starts below them. */
  private steersDue(turn: Turn) {
    turn.steersDue = true
    this.mapper.endReply()
  }

  /**
   * Moves the waiting steers below what the reply that just ended showed after they were sent, such as a tool
   * call. agy finishes that reply before it takes them, so T3 Code orders a steer after it. The thread keeps an
   * item where it first came, so each steer leaves it and comes back at its end.
   */
  private lowerSteers(turn: Turn) {
    turn.steers.lower()
  }

  /** The agent took the waiting steers, so they no longer show as waiting. */
  private takeSteers(turn: Turn) {
    turn.steers.takeAll()
    turn.steersDue = false
  }

  /**
   * Hands each steer the agent has not taken to the window's queue, where the user can send, edit or drop it.
   * The turn ended without it: a stop, a failure or the session's close cut it off. It leaves the thread.
   */
  private giveBackSteers(turn: Turn) {
    turn.steers.returnToQueue()
  }

  /**
   * A request shows as its own item until it is answered. Its id is the tool call's, which shows separately.
   * Comet approves a call of its own tools itself, once, in every mode: the user chose the thread's
   * permission mode, and work handed to another agent runs no broader than it. A request that offers no
   * way to allow it once waits for the user.
   */
  private ask = (request: PermissionRequest): Promise<PermissionResponse> => {
    const own = this.hooks.isCometTool?.(request, this.options.tools) ? permissionResponse(request, "allow") : undefined
    if (own && own !== CANCELLED) return Promise.resolve(own)
    if (this.hooks.isQuestion?.(request)) return this.hold({ item: questionItem(request), reply: (answers) => questionResponse(request, answers), cancelled: CANCELLED })
    const tools = this.options.tools
    return this.hold({ item: permissionItem(request, this.hooks.tools, tools), permit: (answer) => permissionResponse(request, answer, tools), cancelled: CANCELLED })
  }

  /** A form shows as a question item, with its call's id when a call asks it. A form the hooks cannot read is declined. */
  private elicit = (request: ElicitationRequest): Promise<ElicitationResponse> => {
    const form = this.hooks.readForm?.(request)
    if (!form) return Promise.resolve(FORM_DECLINED)
    const id = request.toolCallId || crypto.randomUUID()
    const item: Extract<ThreadItem, { type: "question" }> = { type: "question", id: `question:${id}`, requestId: id, questions: form.questions }
    return this.hold({ item, reply: (answers) => (answers ? form.respond(answers) : FORM_CANCELLED), cancelled: FORM_CANCELLED })
  }

  /** Shows a request until the user answers it. One with no turn open starts one, for an agent that works on its own. */
  private hold<Reply>(request: Omit<AcpRequest, "resolve">): Promise<Reply> {
    return new Promise<Reply>((resolve) => {
      if (!this.turn && this.hooks.background) this.selfStart()
      // A request is output of the reply under way, as T3 Code counts it.
      if (this.turn?.steersDue) this.takeSteers(this.turn)
      this.requests.add({ ...request, resolve: resolve as (reply: unknown) => void })
      if (this.turn) this.wait(this.turn)
    })
  }

  /** The user answered a request, so the agent goes on with its turn. */
  private answered() {
    const turn = this.turn
    if (!turn) return
    turn.after?.answered()
    if (turn.prompting) turn.silence?.restart()
    this.wait(turn)
  }

  /**
   * Waits for a turn that goes on after its prompt to end. A request that waits for the user holds the
   * turn with no limit. A stop ends it as stopped once the agent is quiet. Otherwise it ends as completed,
   * and the flavor's check may find that it failed, or, once in a turn, that it hit an error that may pass.
   */
  private wait(turn: Turn) {
    if (this.turn !== turn || turn.prompting || !turn.after) return
    const stopping = this.stop.pending
    if (!stopping && this.requests.waiting) return turn.after.clear()
    turn.after.wait(stopping, () => {
      const failure = stopping ? undefined : turn.check?.()
      if (!this.resumes(turn, failure)) this.conclude(turn, stopping, failure)
    })
  }

  private cancelRequests() {
    this.requests.settleAll((request) => request.cancelled)
  }

  /**
   * Ends a turn whose latest prompt answered. `prompt` counts which prompt it was, and an answer a steer
   * superseded changes nothing. The flavor's check may find that the turn failed, or, once in a turn, that it
   * hit an error that may pass, and the turn goes on. A stopped turn is not checked. A turn whose agent goes
   * on with a call it runs past the prompt, or has a reply queued, waits for that instead. A `cancelled` nobody
   * asked for waits briefly for the agent to exit, whose error then fails the turn in `ended`. A turn whose
   * agent stays up ends as stopped.
   */
  private finish(turn: Turn, stopReason: StopReason, prompt: number) {
    if (this.turn !== turn || prompt !== turn.prompts) return
    turn.prompting = false
    turn.silence?.clear()
    if (stopReason === "cancelled" && !this.stop.pending) {
      turn.exitWait = setTimeout(() => this.conclude(turn, true), CANCEL_EXIT_GRACE_MS)
      return
    }
    const stopped = this.stop.pending
    // The agent answered the latest prompt, so it took the steers before it.
    if (!stopped) this.takeSteers(turn)
    const failure = stopped ? undefined : turn.check?.(stopReason)
    if (this.resumes(turn, failure)) return
    const unfinished = UNFINISHED_STOPS[stopReason]
    if (!stopped && !failure && !unfinished && (turn.after?.holds() || turn.after?.pending())) {
      // The prompt's reply has ended, though its turn goes on.
      for (const event of this.mapper.finish(Date.now())) this.emit(event)
      turn.after.promptAnswered()
      turn.check = this.watch(turn.check)
      return this.wait(turn)
    }
    this.conclude(turn, stopped, failure, unfinished)
  }

  /**
   * Goes on after an error that may pass, once in a turn: shows it, in place of the reply that only repeats it,
   * and sends the flavor's prompt so the agent goes on with the turn. Says whether it did.
   */
  private resumes(turn: Turn, failure: PromptFailure | undefined): boolean {
    const live = this.live
    if (!failure?.resumeWith || turn.resumed || !live) return false
    const { message, repeats, resumeWith } = failure
    turn.resumed = true
    if (repeats) for (const event of this.mapper.dropText(repeats)) this.emit(event)
    for (const event of this.mapper.finish(Date.now())) this.emit(event)
    this.emit({ kind: "item", item: { type: "notice", id: crypto.randomUUID(), text: `${message}\nComet asked the agent to go on.`, warning: true } })
    void this.prompt(turn, live, resumeWith, [])
    return true
  }

  /** Emits a running compaction item while a `/compact` turn executes on an agent that does not stream ACP compaction updates. */
  private beginCompaction(turn: Turn) {
    const id = `compaction:${turn.id}`
    const preTokens = this.mapper.takeLastTokens()
    turn.compactionId = id
    turn.compactionPreTokens = preTokens
    this.emit({ kind: "item", item: { type: "compaction", id, status: "running", ...(preTokens !== undefined ? { preTokens } : {}) } })
  }

  /** Re-arms fallback prompt-injected tool instructions after compaction when `_meta` system prompt append was not used. */
  private noteCompacted() {
    if (!this.metaInstructed && this.options.tools) this.instruct = true
  }

  /** Settles any Comet-tracked or ACP-tracked compaction when a turn concludes. */
  private settleCompaction(turn: Turn, stopped: boolean, failed: boolean) {
    if (stopped) {
      for (const event of this.mapper.endCompactions("stopped")) this.emit(event)
      if (turn.compactionId) {
        this.emit({ kind: "item", item: { type: "compaction", id: turn.compactionId, status: "stopped", ...(turn.compactionPreTokens !== undefined ? { preTokens: turn.compactionPreTokens } : {}) } })
        turn.compactionId = undefined
        turn.compactionPreTokens = undefined
      }
      return
    }
    if (failed) {
      for (const event of this.mapper.endCompactions("failed")) this.emit(event)
      if (turn.compactionId) {
        this.emit({ kind: "item", item: { type: "compaction", id: turn.compactionId, status: "failed", ...(turn.compactionPreTokens !== undefined ? { preTokens: turn.compactionPreTokens } : {}) } })
        turn.compactionId = undefined
        turn.compactionPreTokens = undefined
      }
      return
    }
    for (const event of this.mapper.endCompactions("stopped")) this.emit(event)
    if (turn.acpCompaction) return
    const checked = turn.compactionCheck?.()
    const compacted = checked?.compacted === true || ((!checked || !checked.readable) && turn.compacts && !!this.commands?.has("compact") && !turn.producedOutput)
    if (compacted) {
      const id = turn.compactionId ?? `compaction:${turn.id}`
      const preTokens = this.mapper.takeLastTokens(true) ?? turn.compactionPreTokens
      this.emit({ kind: "item", item: { type: "compaction", id, status: "done", ...(preTokens !== undefined ? { preTokens } : {}) } })
      this.emit({ kind: "context", reading: null })
      turn.compactionId = undefined
      turn.compactionPreTokens = undefined
      this.noteCompacted()
    } else if (turn.compactionId) {
      this.emit({ kind: "items.remove", ids: [turn.compactionId] })
      turn.compactionId = undefined
      turn.compactionPreTokens = undefined
    }
  }

  /** Ends a turn that ran its course, with the failure its check found or the reason it did not finish. */
  private conclude(turn: Turn, stopped: boolean, failure?: PromptFailure, unfinished?: string) {
    if (this.turn !== turn) return
    if (failure?.repeats) for (const event of this.mapper.dropText(failure.repeats)) this.emit(event)
    const problem = failure?.message ?? unfinished
    if (!stopped) {
      for (const event of this.mapper.endTools("failed", problem === undefined)) this.emit(event)
    }
    this.settleCompaction(turn, stopped, problem !== undefined)
    if (problem) this.emit({ kind: "item", item: errorItem(problem) })
    this.endTurn(turn, { isError: problem !== undefined, stopped })
  }

  /** What the flavor reads now, to check the work the agent does from here on. `turn` is the check of the turn so far, if any. */
  private watch(turn?: PromptCheck): PromptCheck | undefined {
    return this.live ? this.hooks.watchPrompt?.(this.live.sessionId, turn) : undefined
  }

  /**
   * Ends the turn after an error, which shows in the thread. A sign-in the agent needs signs the account out.
   * Tool calls left open end as unfinished. An agent that answered with an error is still alive, so only the
   * calls it never started end. Any other error means its process is gone, or Comet closed it.
   */
  private fail(turn: Turn, error: unknown) {
    if (this.turn !== turn) return
    const signIn = this.signInNeeded || (error instanceof RpcError && error.code === AUTH_REQUIRED)
    this.signInNeeded = false
    const shown = signIn ? this.hooks.signedOut() : error
    if (signIn) this.process?.close()
    for (const event of this.mapper.endTools("failed", error instanceof RpcError && !signIn)) this.emit(event)
    this.settleCompaction(turn, false, true)
    this.subagents.stopRunning()
    this.emit({ kind: "item", item: errorItem(shown) })
    this.endTurn(turn)
  }

  /**
   * Finishes the text being written, adds the result when there is one, and saves the thread. A stop ends
   * the tool calls left open as stopped, since nothing else would end them.
   */
  private endTurn(turn: Turn, result?: { readonly isError: boolean; readonly stopped: boolean }) {
    this.giveBackSteers(turn)
    const now = Date.now()
    if (result?.stopped) {
      for (const event of this.mapper.endTools("stopped")) this.emit(event)
      this.settleCompaction(turn, true, false)
      this.subagents.stopRunning(now)
    } else if (this.live) {
      this.subagents.sync(this.live.sessionId, now)
    }
    for (const event of this.mapper.finish(now)) this.emit(event)
    if (result) this.emit({ kind: "item", item: { type: "result", id: resultId(turn.id), durationMs: now - turn.start, isError: result.isError, ...(result.stopped ? { stopped: true } : {}) } })
    this.stop.clear()
    turn.after?.clear()
    turn.silence?.clear()
    clearTimeout(turn.exitWait)
    this.turn = undefined
    if (turn.after) this.nextCheck = this.watch()
    this.emit({ kind: "status", busy: false })
  }
}

/** Comet's tools as an MCP server the agent connects to over HTTP. */
const toolServers = (tools: McpEndpoint | undefined): McpServer[] =>
  tools ? [{ type: "http", name: tools.name, url: tools.url, headers: [{ name: "Authorization", value: tools.authorization }] }] : []

