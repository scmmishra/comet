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
import type { CommandCache } from "./commands"
import type { ModelCache } from "./models"
import { modeId, resolvedMode, type ResolvedMode } from "./modes"
import { antigravityTools, isCometTool } from "./normalize"
import { pendingReply } from "./pending-reply"
import { CANCELLED, permissionItem, permissionResponse, questionItem, questionResponse } from "./permissions"
import { promptContent } from "./prompt"
import { watchCompaction, watchPrompt, watchReply, type CompactionCheck, type PromptCheck, type PromptFailure } from "./prompt-outcome"
import {
  AUTH_REQUIRED,
  type AvailableCommand,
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
import { TranscriptUsageReader, type TranscriptUsageSnapshot } from "./transcript-usage"
import { signInLink } from "./sign-in-link"
import { PromptSilence, type SilenceWatch } from "./silence"
import type { ToolReader } from "./tools"
import { AntigravitySubagents } from "./subagents"
import { UpdateMapper } from "./updates"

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
  learnCommands?(dir: string, commands: readonly AvailableCommand[]): void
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

export function antigravityHooks(host: DriverHost, models: ModelCache, commands?: CommandCache): AntigravityHooks {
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
    learnCommands: (dir, available) => commands?.learn(dir, available),
    readChildren,
    readChildTranscript,
  }
}

const UNFINISHED_STOPS: Partial<Record<StopReason, string>> = {
  refusal: "The agent refused this request. Its next turn won't include this message or its reply.",
  max_tokens: "The agent stopped because its reply reached the output token limit.",
  max_turn_requests: "The agent stopped because it reached its request limit for this turn.",
}

export const CANCEL_EXIT_GRACE_MS = 3_000

const SELF_STARTED = "The agent started a turn on its own."
const isCompactPrompt = (text: string, images: readonly ImageAttachment[]) => !images.length && isCompactCommand(text)

interface Live {
  readonly connection: AcpConnection
  readonly sessionId: string
  mode?: string
}

type UserItem = Extract<ThreadItem, { type: "user" }>

interface Turn {
  readonly id: string
  readonly start: number
  prompting: boolean
  prompts: number
  readonly steers: SteerBuffer
  steersDue: boolean
  resumed?: boolean
  readonly after?: AfterPrompt
  silence?: PromptSilence
  check?: PromptCheck
  readonly compacts: boolean
  compactionId?: string
  compactionPreTokens?: number
  acpCompaction: boolean
  producedOutput: boolean
  compactionCheck?: CompactionCheck
  exitWait?: ReturnType<typeof setTimeout>
}

interface AcpRequest extends OpenRequest<unknown> {
  readonly permit?: (answer: PermissionAnswer) => PermissionResponse
  readonly reply?: (answers: Readonly<Record<string, string>> | undefined) => unknown
  readonly cancelled: unknown
}

const FORM_CANCELLED: ElicitationResponse = { action: "cancel" }
const FORM_DECLINED: ElicitationResponse = { action: "decline" }

export class AntigravitySession implements DriverSession {
  private readonly emit: Emit
  private readonly mapper: UpdateMapper
  private readonly stop: Stop
  private readonly requests: RequestBroker<unknown, AcpRequest>
  private readonly subagents: AntigravitySubagents
  private settings: RunSettings
  private configOptions: readonly ConfigOption[] = []
  private sessionId?: string
  private process?: Process
  private starting?: Promise<Live>
  private live?: Live
  private turn?: Turn
  private nextCheck?: PromptCheck
  private instruct: boolean
  private metaInstructed = false
  private commands?: ReadonlySet<string>
  private signInNeeded = false
  private closed = false
  private defaultModel?: string
  private readonly defaultEfforts = new Map<string, string>()
  private applying?: Promise<void>
  private applyDirty = false
  private transcriptUsage?: { readonly sessionId: string; readonly reader: TranscriptUsageReader }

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

  steer(text: string, images: readonly ImageAttachment[] = []) {
    if (this.closed) return
    const turn = this.turn
    const live = this.live
    if (!turn || !live) return this.send(text, images)
    const item: UserItem = { ...userItem(crypto.randomUUID(), text, images, true), waiting: true }
    turn.steers.add(item)
    if (!(turn.after?.replying ?? true)) this.steersDue(turn)
    void this.prompt(turn, live, text, images)
  }

  async interrupt() {
    const turn = this.turn
    if (!turn || !this.stop.begin()) return
    this.cancelRequests()
    if (this.live) this.live.connection.cancel(this.live.sessionId)
    else if (turn.prompting) this.process?.close()
    this.wait(turn)
  }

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
      if (this.stop.pending) return this.finish(turn, "cancelled", turn.prompts)
      return this.fail(turn, error instanceof StartTimeout ? new Error(`${error.message} The next message starts it again.`) : error)
    }
    if (this.closed) return
    if (this.stop.pending) return this.finish(turn, "cancelled", turn.prompts)
    await this.prompt(turn, live, text, images)
  }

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

  private watchSilence(turn: Turn, live: Live) {
    const { silence } = this.hooks
    if (!silence) return
    turn.silence?.clear()
    const replied = silence.watchReply(live.sessionId)
    turn.silence = new PromptSilence(silence.limitMs, (id) => this.mapper.call(id), () => this.requests.waiting, () => this.silent(turn, live, silence.limitMs, replied))
    turn.silence.restart()
  }

  // agy may still hold the silent prompt, so its process ends.
  private silent(turn: Turn, live: Live, limitMs: number, replied: () => boolean) {
    if (this.turn !== turn || this.stop.pending) return
    live.connection.close()
    const failure = turn.check?.()
    for (const event of this.mapper.endTools("failed")) this.emit(event)
    const finished = replied()
    if (finished) this.takeSteers(turn)
    this.conclude(turn, false, failure, finished ? undefined : `The agent sent nothing for ${limitMs / 60_000} minutes, so Comet stopped it. The next message starts it again.`)
  }

  private content(text: string, images: readonly ImageAttachment[]) {
    const instructions = this.instruct && !isSlashCommand(text) ? this.options.tools?.instructions : undefined
    if (instructions) this.instruct = false
    return promptContent(text, images, instructions)
  }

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
    let gone: Error | undefined
    const connection = await AcpConnection.open(
      process,
      {
        update: (notification) => void (replaying || this.update(notification)),
        permission: this.ask,
        ...(this.hooks.readForm ? { elicit: this.elicit } : {}),
        closed: (error) => {
          gone = error
          this.ended(process, error)
        },
        stray: (line) => {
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

  // agy may not say why a resume failed, so a load tells.
  private async sessionGone(connection: AcpConnection, sessionId: string, params: SessionParams, refused: unknown): Promise<boolean> {
    const gone = (error: unknown) => error instanceof RpcError && !!this.hooks.sessionGone?.(error, sessionId)
    if (!this.hooks.sessionGone || !(refused instanceof RpcError) || refused.code === AUTH_REQUIRED) return false
    return gone(refused) || connection.loadSession(sessionId, params).then(() => false, gone)
  }

  private forget(): Error {
    this.sessionId = undefined
    this.instruct = !!this.options.tools
    this.metaInstructed = false
    this.options.onSessionLost?.()
    return conversationLost("The agent")
  }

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
    const model = modelOption(this.configOptions)
    const wanted = this.settings.model === DEFAULT_MODEL ? this.defaultModel : this.settings.model
    if (model && wanted && model.currentValue !== wanted && choices(model).some((choice) => choice.value === wanted)) {
      await this.setOption(live, model.id, wanted)
    }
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
    if (update.sessionUpdate === "available_commands_update") {
      this.commands = new Set(update.availableCommands.map((command) => command.name.trim().toLowerCase()))
      this.hooks.learnCommands?.(this.dir, update.availableCommands)
      if (this.live && this.turn?.compacts && this.turn.prompting && !this.turn.compactionId && !this.turn.acpCompaction && this.commands.has("compact")) {
        this.beginCompaction(this.turn)
      }
      return
    }
    if (update.sessionUpdate === "compaction_update" || update.sessionUpdate === "compaction_summary_chunk") {
      if (this.turn) {
        this.turn.acpCompaction = true
        if (this.turn.compactionId) {
          this.emit({ kind: "items.remove", ids: [this.turn.compactionId] })
          this.turn.compactionId = undefined
        }
      }
      if (update.sessionUpdate === "compaction_update" && update.status === "completed") this.noteCompacted()
    }
    if (!this.turn && this.hooks.background && opensTurn(update)) this.selfStart()
    const events = this.mapper.map(update, Date.now())
    for (const event of events) {
      if (event.kind === "context") {
        if (event.reading) {
          const extra = this.readTranscriptUsage()
          this.emit(extra ? { kind: "context", reading: { ...event.reading, ...extra } } : event)
        } else {
          this.transcriptUsage?.reader.clearLast()
          this.emit(event)
        }
      } else {
        this.emit(event)
      }
    }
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

  private steersDue(turn: Turn) {
    turn.steersDue = true
    this.mapper.endReply()
  }

  private lowerSteers(turn: Turn) {
    turn.steers.lower()
  }

  private takeSteers(turn: Turn) {
    turn.steers.takeAll()
    turn.steersDue = false
  }

  private giveBackSteers(turn: Turn) {
    turn.steers.returnToQueue()
  }

  private ask = (request: PermissionRequest): Promise<PermissionResponse> => {
    const own = this.hooks.isCometTool?.(request, this.options.tools) ? permissionResponse(request, "allow") : undefined
    if (own && own !== CANCELLED) return Promise.resolve(own)
    if (this.hooks.isQuestion?.(request)) return this.hold({ item: questionItem(request), reply: (answers) => questionResponse(request, answers), cancelled: CANCELLED })
    const tools = this.options.tools
    return this.hold({ item: permissionItem(request, this.hooks.tools, tools), permit: (answer) => permissionResponse(request, answer, tools), cancelled: CANCELLED })
  }

  private elicit = (request: ElicitationRequest): Promise<ElicitationResponse> => {
    const form = this.hooks.readForm?.(request)
    if (!form) return Promise.resolve(FORM_DECLINED)
    const id = request.toolCallId || crypto.randomUUID()
    const item: Extract<ThreadItem, { type: "question" }> = { type: "question", id: `question:${id}`, requestId: id, questions: form.questions }
    return this.hold({ item, reply: (answers) => (answers ? form.respond(answers) : FORM_CANCELLED), cancelled: FORM_CANCELLED })
  }

  private hold<Reply>(request: Omit<AcpRequest, "resolve">): Promise<Reply> {
    return new Promise<Reply>((resolve) => {
      if (!this.turn && this.hooks.background) this.selfStart()
      if (this.turn?.steersDue) this.takeSteers(this.turn)
      this.requests.add({ ...request, resolve: resolve as (reply: unknown) => void })
      if (this.turn) this.wait(this.turn)
    })
  }

  private answered() {
    const turn = this.turn
    if (!turn) return
    turn.after?.answered()
    if (turn.prompting) turn.silence?.restart()
    this.wait(turn)
  }

  // A request that waits for the user holds the turn with no limit.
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

  private finish(turn: Turn, stopReason: StopReason, prompt: number) {
    if (this.turn !== turn || prompt !== turn.prompts) return
    turn.prompting = false
    turn.silence?.clear()
    if (stopReason === "cancelled" && !this.stop.pending) {
      turn.exitWait = setTimeout(() => this.conclude(turn, true), CANCEL_EXIT_GRACE_MS)
      return
    }
    const stopped = this.stop.pending
    if (!stopped) this.takeSteers(turn)
    const failure = stopped ? undefined : turn.check?.(stopReason)
    if (this.resumes(turn, failure)) return
    const unfinished = UNFINISHED_STOPS[stopReason]
    if (!stopped && !failure && !unfinished && (turn.after?.holds() || turn.after?.pending())) {
      for (const event of this.mapper.finish(Date.now())) this.emit(event)
      turn.after.promptAnswered()
      turn.check = this.watch(turn.check)
      return this.wait(turn)
    }
    this.conclude(turn, stopped, failure, unfinished)
  }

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

  private beginCompaction(turn: Turn) {
    const id = `compaction:${turn.id}`
    const preTokens = this.mapper.takeLastTokens()
    turn.compactionId = id
    turn.compactionPreTokens = preTokens
    this.emit({ kind: "item", item: { type: "compaction", id, status: "running", ...(preTokens !== undefined ? { preTokens } : {}) } })
  }

  private noteCompacted() {
    if (!this.metaInstructed && this.options.tools) this.instruct = true
  }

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
      this.transcriptUsage?.reader.clearLast()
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

  private readTranscriptUsage(): TranscriptUsageSnapshot | undefined {
    const sessionId = this.live?.sessionId
    if (!sessionId) return undefined
    if (this.transcriptUsage?.sessionId !== sessionId) {
      const reader = TranscriptUsageReader.forSession(sessionId)
      if (!reader) return undefined
      this.transcriptUsage = { sessionId, reader }
    }
    return this.transcriptUsage.reader.read()
  }

  private watch(turn?: PromptCheck): PromptCheck | undefined {
    return this.live ? this.hooks.watchPrompt?.(this.live.sessionId, turn) : undefined
  }

  // An agent that answered with an error is still alive, so only calls it never started end.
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

const toolServers = (tools: McpEndpoint | undefined): McpServer[] =>
  tools ? [{ type: "http", name: tools.name, url: tools.url, headers: [{ name: "Authorization", value: tools.authorization }] }] : []
