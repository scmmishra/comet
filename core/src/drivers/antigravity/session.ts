import { DEFAULT_MODEL, isCompactCommand, isSlashCommand, PERMISSION_NAMES, type BackgroundTask, type ContextReading, type ImageAttachment, type PermissionAnswer, type PermissionMode, type RunSettings, type ThreadEvent, type ThreadItem } from "@comet/protocol"
import { IDLE_CLOSE_MS, MODES_WITHOUT_PLAN, NULL_PRESENTER, type CometToolPresenter, type DriverHost, type DriverSession, type DriverSessionConfig, type Emit, type McpEndpoint } from "../../engine/driver"
import { RequestBroker, type OpenRequest } from "../../engine/requests"
import { SteerBuffer } from "../../engine/steers"
import { cutSummary } from "../../engine/steps"
import { Stop } from "../../engine/stopping"
import { conversationLost, errorItem, resultId, selfStartedItem, userItem } from "../../engine/turn-items"
import { RpcError } from "../../platform/json-rpc"
import type { Process } from "../../platform/process"
import { firstLine, isRecord } from "../../platform/text"
import { AfterPrompt, callOf, hasEnded, HOLD_LIMIT_MS, isOutput, opensTurn, PromptSilence, REPLY_LIMIT_MS, type BackgroundWork, type SilenceWatch } from "./after-prompt"
import { pendingReply, removeSessionFiles, TranscriptUsageReader } from "./brain"
import { AntigravitySubagents, childrenAtWork, isChildToolCall, readChildrenAsync, readChildTranscriptAsync, startsChildren, type ChildSnapshot, type ChildTranscriptDelta, type ChildTranscriptState, type MaybePromise } from "./children"
import { choices, currentName, modeId, modelOption, resolvedMode, thoughtOption, type ModelCache, type ResolvedMode } from "./models"
import { CANCELLED, permissionItem, permissionResponse, questionItem, questionResponse, readForm, type FormQuestions } from "./permissions"
import { watchCompaction, watchPrompt, watchReply, type CompactionCheck, type PromptCheck, type PromptFailure } from "./prompt-outcome"
import { AcpConnection, AUTH_REQUIRED, StartTimeout, type AvailableCommand, type ConfigOption, type ConnectOptions, type ContentBlock, type ElicitationRequest, type ElicitationResponse, type InitializeResult, type McpServer, type PermissionRequest, type PermissionResponse, type SessionNotification, type SessionParams, type SessionUpdate, type StopReason, type ToolCall } from "./protocol"
import { launchAntigravity, SIGN_IN_PROBLEM, signInLink, type Usage } from "./runtime"
import type { CommandCache } from "./skills"
import { allowsCometTool, antigravityTools, UpdateMapper, type ToolReader } from "./tools"

export interface AntigravityHooks {
  launch(dir: string): Process; readonly connect: ConnectOptions; loaded?(process: Process): Promise<void>; exiting?(sessionId: string, exited: Promise<unknown>): void
  modeId(mode: PermissionMode): string; resolveMode?(mode: PermissionMode): ResolvedMode; readonly tools: ToolReader
  instructionsMeta?(agent: InitializeResult, instructions: string): Readonly<Record<string, unknown>> | undefined
  isQuestion?(request: PermissionRequest): boolean; readForm?(request: ElicitationRequest): FormQuestions | undefined
  allowsCometTool?(request: PermissionRequest, mode: PermissionMode, tools?: McpEndpoint): boolean; sessionGone?(error: RpcError, sessionId: string): boolean
  needsSignIn?(line: string): boolean; watchPrompt?(sessionId: string, turn?: PromptCheck): PromptCheck | undefined
  watchCompaction?(sessionId: string): CompactionCheck | undefined; readonly silence?: SilenceWatch; readonly background?: BackgroundWork
  signedOut(): string; learn(options: readonly ConfigOption[], opened: boolean): void; modelName?(id: string): string; learnModes?(modes: readonly string[]): void
  learnCommands?(dir: string, commands: readonly AvailableCommand[]): void; readonly childPollMs?: number; readonly idleMs?: number
  readonly readChildren?: (sessionId: string) => MaybePromise<readonly ChildSnapshot[] | undefined>
  readonly readChildTranscript?: (childId: string, state: ChildTranscriptState) => MaybePromise<ChildTranscriptDelta>
}

export const CANCEL_EXIT_GRACE_MS = 3_000
const SCHEDULE_TITLES = new Set(["Run schedule", "Running schedule"])
const FORM_CANCELLED: ElicitationResponse = { action: "cancel" }, FORM_DECLINED: ElicitationResponse = { action: "decline" }
const UNFINISHED_STOPS: Partial<Record<StopReason, string>> = {
  refusal: "The agent refused this request. Its next turn won't include this message or its reply.",
  max_tokens: "The agent stopped because its reply reached the output token limit.",
  max_turn_requests: "The agent stopped because it reached its request limit for this turn.",
}
const isSchedule = (call: ToolCall) => SCHEDULE_TITLES.has(call.title ?? "")
const isDaemon = (call: ToolCall) => call.kind === "execute" && isRecord(call.rawInput) && call.rawInput.IsDaemon === true
const runsOn = (call: ToolCall) => isSchedule(call) || call.kind === "execute"
export const antigravityBackground: BackgroundWork = {
  outlivesPrompt: (call) => runsOn(call) && !isDaemon(call),
  runsOn,
  endsReply: (update) => update.sessionUpdate === "usage_update",
  pendingReply, startsChildren, childrenAtWork,
}
export const antigravityHooks = (host: DriverHost, models: ModelCache, usage: Pick<Usage, "clear">, commands?: CommandCache): AntigravityHooks => ({
  launch: (dir) => launchAntigravity(dir),
  connect: { clientInfo: { name: "comet", version: host.coreVersion }, authMethod: "oauth-personal" },
  modeId: (mode) => modeId(mode, models.modes()), resolveMode: (mode) => resolvedMode(mode, models.modes()),
  tools: antigravityTools, readForm, watchPrompt, watchCompaction, readChildren: readChildrenAsync, readChildTranscript: readChildTranscriptAsync,
  instructionsMeta: (agent, append) => ((agent.agentCapabilities?._meta?.antigravity as { systemPrompt?: { append?: unknown } } | undefined)?.systemPrompt?.append === true ? { antigravity: { systemPrompt: { append } } } : undefined),
  isQuestion: (r) => r.toolCall.toolCallId.startsWith("interaction_"),
  allowsCometTool: (r, mode, tools) => !!tools && allowsCometTool(r.toolCall, tools, mode),
  sessionGone: (e, id) => e.code === -32002 && e.reason === `Session not found: ${id}`,
  needsSignIn: (line) => signInLink(line) !== undefined,
  silence: { limitMs: 15 * 60_000, watchReply }, background: antigravityBackground,
  signedOut: () => (usage.clear(), host.publish({ state: "signed-out", problem: SIGN_IN_PROBLEM }), "Sign in to Antigravity in Settings, then send again."),
  learn: (opts, opened) => host.publish({ models: models.learn(opts, opened) }),
  modelName: models.name,
  learnModes: (modes) => host.publish({ models: models.learnModes(modes) }),
  learnCommands: (dir, available) => void commands?.learn(dir, available).catch(() => undefined),
})

interface Live { readonly connection: AcpConnection; readonly sessionId: string; mode?: string }
interface Turn {
  readonly id: string; readonly start: number; readonly steers: SteerBuffer; readonly compacts: boolean; readonly after?: AfterPrompt
  prompting: boolean; prompts: number; steersDue: boolean; resumed?: boolean; silence?: PromptSilence; check?: PromptCheck
  compactionCheck?: CompactionCheck; compactionId?: string; compactionPreTokens?: number; acpCompaction: boolean; producedOutput: boolean
  exitWait?: ReturnType<typeof setTimeout>
}
/** `listed` says that the Background card has it. A schedule has no task, so the card never does. */
interface RunningCommand { readonly task?: BackgroundTask; readonly turnId?: string; listed: boolean }
interface AcpRequest extends OpenRequest<unknown> {
  readonly permit?: (a: PermissionAnswer) => PermissionResponse; readonly reply?: (a: Readonly<Record<string, string>> | undefined) => unknown; readonly cancelled: unknown
}
const compactionItem = (id: string, status: "running" | "done" | "failed" | "stopped", preTokens?: number): ThreadItem =>
  ({ type: "compaction", id, status, ...(preTokens !== undefined ? { preTokens } : {}) })

export class AntigravitySession implements DriverSession {
  private readonly mapper: UpdateMapper; private readonly stop: Stop; private readonly requests: RequestBroker<unknown, AcpRequest>
  private readonly subagents: AntigravitySubagents; private readonly defaultEfforts = new Map<string, string>()
  private settings: RunSettings; private configOptions: readonly ConfigOption[] = []
  private sessionId?: string; private process?: Process; private starting?: Promise<Live>; private live?: Live
  private turn?: Turn; private nextCheck?: PromptCheck; private commands?: ReadonlySet<string>; private defaultModel?: string
  private instruct: boolean; private metaInstructed = false; private signInProblem?: string; private exitReason?: string; private closed = false; private contextGen = 0
  private applying?: Promise<void>; private applyDirty = false
  private readonly commandsRunning = new Map<string, RunningCommand>(); private readonly claims = new Map<string, number>(); private idleTimer?: ReturnType<typeof setTimeout>
  private transcriptUsage?: { readonly sessionId: string; readonly reader: TranscriptUsageReader }

  constructor(private readonly dir: string, private readonly emit: Emit, private readonly options: DriverSessionConfig, private readonly hooks: AntigravityHooks, presenter: CometToolPresenter = NULL_PRESENTER) {
    this.mapper = new UpdateMapper(dir, hooks.tools, presenter); this.stop = new Stop(emit); this.requests = new RequestBroker(emit)
    this.subagents = new AntigravitySubagents((event) => { emit(event); this.waitIdle() }, (id) => hooks.readChildren?.(id), (id, state) => hooks.readChildTranscript?.(id, state) ?? { items: [] }, hooks.childPollMs)
    this.sessionId = options.resume; this.settings = options.settings; this.instruct = !options.resume && !!options.tools
  }

  get busy() { return this.turn !== undefined }
  get refusesSteers() { return !!this.turn && (!this.live || this.requests.waiting || this.stop.pending || this.turn.exitWait !== undefined) }
  send(text: string, images: readonly ImageAttachment[] = []) { if (!this.closed) void this.run(this.startTurn(userItem(crypto.randomUUID(), text, images), true, !images.length && isCompactCommand(text)), text, images) }
  steer(text: string, images: readonly ImageAttachment[] = []) {
    if (this.closed) return
    if (!this.turn || !this.live) return this.send(text, images)
    if (this.waitsOnBackground(this.turn)) return this.handOver(this.turn, text, images)
    this.turn.steers.add({ ...userItem(crypto.randomUUID(), text, images, true), waiting: true })
    if (!(this.turn.after?.replying ?? true)) { this.turn.steersDue = true; this.mapper.endReply() }
    void this.prompt(this.turn, this.live, text, images)
  }
  async interrupt() {
    if (!this.turn || !this.stop.begin()) return
    this.requests.settleAll((r) => r.cancelled)
    if (this.live) this.live.connection.cancel(this.live.sessionId)
    else if (this.turn.prompting) this.process?.close()
    this.wait(this.turn)
  }
  forceStop(): boolean {
    if (!this.stop.pending || !this.turn) return false
    this.requests.settleAll((r) => r.cancelled); this.endTurn(this.turn, { isError: false, stopped: true }); return true
  }
  async configure(settings: RunSettings) { this.settings = settings; this.applyDirty = true; if (this.live) await this.syncSettings(this.live) }
  answerPermission(id: string, answer: PermissionAnswer) { this.requests.answerPermission(id, answer, (o, a) => o.permit?.(a), (o) => { if (answer === "cancel") void this.interrupt().catch(() => undefined); else this.answered(o) }) }
  answerQuestion(id: string, answers: Readonly<Record<string, string>> | undefined) { this.requests.answerQuestion(id, answers, (o, a) => o.reply?.(a), (o) => this.answered(o)) }
  close() {
    if (this.closed) return
    this.closed = true; clearTimeout(this.idleTimer)
    const ephemeralId = this.options.ephemeral ? this.sessionId : undefined, { process } = this
    this.turn?.steers.returnToQueue(); this.clearTurn()
    this.requests.settleAll((r) => r.cancelled); this.subagents.stopRunning(); this.mapper.clearClosed(); this.release(); process?.close()
    if (ephemeralId) void Promise.resolve(process?.exited).then(() => removeSessionFiles(ephemeralId)).catch(() => undefined)
  }

  private get idle() { return !!this.live && !this.turn }
  private waitIdle() { this.claims.clear(); this.countIdle() }
  private get idleMs() { return this.hooks.idleMs ?? IDLE_CLOSE_MS }
  private countIdle() {
    clearTimeout(this.idleTimer)
    if (!this.idle) return
    this.idleTimer = setTimeout(() => { if (this.idle) void this.closeIdle(this.live!) }, this.idleMs)
    this.idleTimer.unref?.()
  }
  private async closeIdle(live: Live) {
    if (await this.worksOn(live).catch(() => true)) return this.countIdle()
    if (this.live !== live || !this.idle) return
    this.release(); live.connection.close(); this.subagents.stopRunning()
  }
  // agy's files can go on saying that it works, so a claim of theirs holds agy no longer than it would hold a turn.
  // It counts the checks and not the clock, which runs on while the Mac sleeps.
  private claimed(claim: "reply" | "children", says: boolean, limitMs: number) {
    if (!says) { this.claims.delete(claim); return false }
    const heldMs = this.claims.get(claim) ?? 0
    this.claims.set(claim, heldMs + this.idleMs)
    return heldMs < limitMs
  }
  // What agy still has to do with no turn open. A command that Comet saw start holds agy until it ends.
  private async worksOn({ sessionId }: Live) {
    const { background } = this.hooks
    const replyDue = this.claimed("reply", !!background?.pendingReply?.(sessionId), REPLY_LIMIT_MS)
    const childrenWork = this.claimed("children", this.subagents.running || this.subagents.commandsRun || !!background?.childrenAtWork?.(sessionId), HOLD_LIMIT_MS)
    return this.commandsRunning.size > 0 || replyDue || childrenWork || (await this.subagents.worked())
  }
  // A turn may end while a command it started still runs, and the thread then may show the command as failed.
  private noteCommand(call: ToolCall) {
    const id = call.toolCallId, known = this.commandsRunning.get(id)
    if (hasEnded(call)) { this.commandsRunning.delete(id); if (known?.listed) this.emitBackground() }
    else if (call.status === "in_progress" && this.hooks.background?.runsOn?.(call)) {
      // A schedule and an MCP call have no command line. They hold agy too, but are no command to show. agy has no call that ends one command.
      const line = this.hooks.tools.command(call), task = line === undefined ? undefined : { id, label: firstLine(line), startedAt: known?.task?.startedAt ?? Date.now(), canStop: false }
      const command = { ...(task ? { task } : {}), ...(known?.turnId ?? this.turn?.id ? { turnId: known?.turnId ?? this.turn?.id } : {}), listed: known?.listed ?? false }
      this.commandsRunning.set(id, command)
      if (isDaemon(call)) this.list([command])
    }
  }
  private list(commands: Iterable<RunningCommand>) {
    const added = [...commands].filter((c) => c.task && !c.listed)
    for (const command of added) command.listed = true
    if (added.length) this.emitBackground()
  }
  private emitBackground() { this.emit({ kind: "background", tasks: [...this.commandsRunning.values()].flatMap(({ task, listed }) => (task && listed ? [task] : [])) }) }
  /** Lets the process go. What ends it from here on is no news. */
  private release() {
    if (this.process && this.sessionId) this.hooks.exiting?.(this.sessionId, this.process.exited)
    this.process = this.live = this.starting = this.commands = undefined; this.metaInstructed = false
    const listed = [...this.commandsRunning.values()].some((command) => command.listed)
    this.commandsRunning.clear(); if (listed) this.emitBackground()
  }

  private emitItem(item: ThreadItem) { this.emit({ kind: "item", item }) }
  private emitAll(events: readonly ThreadEvent[]) { for (const event of events) this.emit(event) }
  private clearTurnCommands(turnId: string) {
    let removedListed = false
    for (const [id, command] of [...this.commandsRunning]) {
      if (command.turnId !== turnId) continue
      this.commandsRunning.delete(id)
      if (command.listed) removedListed = true
    }
    if (removedListed) this.emitBackground()
  }
  private takeSteers(turn: Turn) { turn.steers.takeAll(); turn.steersDue = false }
  private clearTurn() { this.stop.clear(); this.turn?.after?.clear(); this.turn?.silence?.clear(); clearTimeout(this.turn?.exitWait); this.turn = undefined }
  // A reply agy holds in its inbox belongs to this turn. Concluding a failed turn ends its running calls as failed. Both keep the message as a steer.
  private waitsOnBackground(turn: Turn) { return !turn.prompting && !!turn.after?.idle && !turn.after.pending() && !turn.check?.() }
  // agy is idle and the turn only waits on background work, so a message is a prompt of its own, as in Claude Code.
  private handOver(turn: Turn, text: string, images: readonly ImageAttachment[]) {
    const held = turn.after
    this.conclude(turn, false)
    this.send(text, images)
    if (held && this.turn?.after) held.carry(this.turn.after)
  }
  private selfStart() { this.startTurn(selfStartedItem(crypto.randomUUID(), "The agent started a turn on its own.", Date.now()), false) }

  private startTurn(opener: ThreadItem, prompting: boolean, compacts = false): Turn {
    const work = this.hooks.background
    const turn: Turn = {
      id: opener.id, start: Date.now(), prompting, prompts: 0, compacts, acpCompaction: false, producedOutput: false,
      steers: new SteerBuffer(this.emit, this.options.onUnsent), steersDue: false,
      ...(work ? { after: new AfterPrompt(work, (id) => this.mapper.call(id), () => this.live?.sessionId) } : {}),
    }
    if (!prompting && this.nextCheck) turn.check = this.nextCheck
    this.emitItem(opener); this.turn = turn; this.emit({ kind: "status", busy: true })
    return turn
  }

  private async run(turn: Turn, text: string, images: readonly ImageAttachment[]) {
    let live: Live
    try { live = await (this.starting ??= this.start().catch((e) => { this.starting = undefined; throw e })) } catch (error) {
      if (this.closed) return
      return this.stop.pending ? this.finish(turn, "cancelled", turn.prompts) : this.fail(turn, error instanceof StartTimeout ? new Error(`${error.message} The next message starts it again.`) : error)
    }
    if (!this.closed) return this.stop.pending ? this.finish(turn, "cancelled", turn.prompts) : this.prompt(turn, live, text, images)
  }

  private async prompt(turn: Turn, live: Live, text: string, images: readonly ImageAttachment[]) {
    const prompt = ++turn.prompts
    turn.prompting = true; turn.after?.clear()
    turn.check ??= this.hooks.watchPrompt?.(live.sessionId); turn.compactionCheck ??= this.hooks.watchCompaction?.(live.sessionId)
    if (turn.compacts && !turn.compactionId && !turn.acpCompaction && this.commands?.has("compact")) this.beginCompaction(turn)
    if (this.hooks.silence) {
      const { limitMs, watchReply: watch } = this.hooks.silence, replied = watch(live.sessionId)
      turn.silence?.clear()
      turn.silence = new PromptSilence(limitMs, () => this.requests.waiting, () => this.silent(turn, live, limitMs, replied))
      turn.silence.restart()
    }
    try { this.finish(turn, await live.connection.prompt(live.sessionId, this.content(text, images)), prompt) }
    catch (error) { if (prompt === turn.prompts) this.fail(turn, error) }
  }

  // agy may still hold the silent prompt, so its process ends.
  private silent(turn: Turn, live: Live, limitMs: number, replied: () => boolean) {
    if (this.turn !== turn || this.stop.pending) return
    const failure = turn.check?.(), finished = replied()
    const silence = finished ? undefined : `The agent sent nothing for ${limitMs / 60_000} minutes, so Comet stopped it. The next message starts it again.`
    this.exitReason = failure?.message ?? silence
    live.connection.close()
    this.emitAll(this.mapper.endTools("failed"))
    if (finished) this.takeSteers(turn)
    this.conclude(turn, false, failure, silence)
  }

  private content(text: string, images: readonly ImageAttachment[]): ContentBlock[] {
    const instructions = this.instruct && !isSlashCommand(text) ? this.options.tools?.instructions : undefined
    if (instructions) this.instruct = false
    const words = instructions ? `<comet_instructions>\n${instructions.trim()}\n</comet_instructions>\n\n<user_request>\n${text}\n</user_request>` : text
    return [...(words ? [{ type: "text" as const, text: words }] : []), ...images.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mediaType }))]
  }

  private async start(): Promise<Live> {
    const process = (this.process = this.hooks.launch(this.dir))
    this.subagents.processStartedAt = Date.now()
    this.signInProblem = this.exitReason = undefined
    let replaying = false, gone: Error | undefined
    const checkOpen = () => { if (this.closed || gone) throw gone ?? new Error("The session was closed.") }
    const connection = await AcpConnection.open(process, {
      update: (n) => void (replaying || this.update(n)), permission: this.ask, ...(this.hooks.readForm ? { elicit: this.elicit } : {}),
      closed: (error) => { gone = error; this.ended(process, error) },
      stray: (line) => { if (this.hooks.needsSignIn?.(line)) { this.exitReason = this.signInProblem ??= this.hooks.signedOut(); process.close() } },
    }, this.hooks.connect)
    try {
      checkOpen()
      const tools = this.options.tools, meta = tools && this.hooks.instructionsMeta?.(connection.agent, tools.instructions), resume = this.sessionId
      const mcpServers: McpServer[] = tools ? [{ type: "http", name: tools.name, url: tools.url, headers: [{ name: "Authorization", value: tools.authorization }] }] : []
      const params: SessionParams = { cwd: this.dir, mcpServers, ...(meta ? { _meta: meta } : {}) }
      const setup = await (resume ? connection.resumeSession(resume, params) : connection.newSession(params)).catch(async (error) => {
        replaying = true
        // agy may not say why a resume failed, so a load tells.
        const isGone = (e: unknown) => e instanceof RpcError && !!this.hooks.sessionGone?.(e, resume!)
        if (!resume || !this.hooks.sessionGone || !(error instanceof RpcError) || error.code === AUTH_REQUIRED || !(isGone(error) || (await connection.loadSession(resume, params).then(() => false, isGone)))) throw error
        this.sessionId = undefined; this.instruct = !!this.options.tools; this.metaInstructed = false; this.options.onSessionLost?.()
        throw conversationLost("The agent")
      })
      checkOpen()
      if (!this.sessionId) { if (!setup.sessionId) throw new Error("The agent opened a session without an id."); this.sessionId = setup.sessionId; this.options.onSessionId(setup.sessionId) }
      if (meta) { this.instruct = false; this.metaInstructed = true }
      const live: Live = { connection, sessionId: this.sessionId, ...(setup.modes ? { mode: setup.modes.currentModeId } : {}) }
      this.take(setup.configOptions ?? [], !resume)
      if (setup.modes?.availableModes) this.hooks.learnModes?.(setup.modes.availableModes.map((m) => m.id))
      await this.syncSettings(live); await this.hooks.loaded?.(process); checkOpen()
      return (this.live = live)
    } catch (error) { connection.close(); throw error }
  }

  private ended(process: Process, error: Error) {
    if (this.process !== process) return
    this.release()
    const why = this.exitReason ?? error.message
    this.exitReason = undefined
    this.options.onExit?.(why)
    this.requests.settleAll((r) => r.cancelled); this.subagents.stopRunning()
    if (!this.turn) { this.emitAll(this.mapper.endTools("failed")); this.mapper.clearClosed() }
    else if (!this.turn.prompting) this.fail(this.turn, error)
  }

  private syncSettings(live: Live): Promise<void> {
    this.applyDirty = true
    return (this.applying ??= (async () => { while (this.applyDirty && !this.closed) { this.applyDirty = false; await this.apply(live) } })().finally(() => { this.applying = undefined }))
  }

  private async apply(live: Live) {
    const askedMode = this.settings.permissionMode
    const resolved = this.hooks.resolveMode ? this.hooks.resolveMode(askedMode) : { mode: askedMode, id: this.hooks.modeId(askedMode), fellBack: false }
    if (resolved.fellBack) {
      this.settings = { ...this.settings, permissionMode: resolved.mode }
      this.emitItem({ type: "notice", id: `mode:${crypto.randomUUID()}`, text: `Antigravity does not support ${PERMISSION_NAMES[askedMode]} on this account, so Comet switched this thread to ${PERMISSION_NAMES[resolved.mode]}.`, warning: true })
      this.options.onModeChanged?.(resolved.mode)
    }
    if (resolved.id !== live.mode) { await live.connection.setMode(live.sessionId, resolved.id); live.mode = resolved.id }
    const setIfValid = async (opt: ConfigOption | undefined, wanted: string | undefined) => {
      if (!opt || !wanted || opt.currentValue === wanted || !choices(opt).some((c) => c.value === wanted)) return
      const updated = await live.connection.setConfigOption(live.sessionId, opt.id, wanted)
      if (updated) this.take(updated)
    }
    await setIfValid(modelOption(this.configOptions), this.settings.model === DEFAULT_MODEL ? this.defaultModel : this.settings.model)
    const active = modelOption(this.configOptions)?.currentValue
    await setIfValid(thoughtOption(this.configOptions), this.settings.effort ?? (typeof active === "string" ? this.defaultEfforts.get(active) : undefined))
  }

  private take(options: readonly ConfigOption[], opened = false) {
    this.configOptions = options; this.hooks.learn(options, opened)
    const model = modelOption(options), thought = thoughtOption(options)
    if (model && typeof model.currentValue === "string") {
      if (opened || this.defaultModel === undefined) this.defaultModel = model.currentValue
      if (thought && typeof thought.currentValue === "string" && (opened || !this.defaultEfforts.has(model.currentValue))) this.defaultEfforts.set(model.currentValue, thought.currentValue)
    }
    const name = this.pickedName()
    if (name) this.emit({ kind: "init", model: name })
  }
  private pickedName(): string | undefined {
    const picked = modelOption(this.configOptions), name = picked && currentName(picked)
    if (!name) return undefined
    const id = String(picked.currentValue), label = this.hooks.modelName?.(id)
    return label && label !== id ? label : name
  }

  private update = ({ update }: SessionNotification) => {
    if (this.closed) return
    if (update.sessionUpdate === "config_option_update") return this.take(update.configOptions)
    if (update.sessionUpdate === "current_mode_update") {
      if (!this.live) return
      this.live.mode = update.currentModeId
      const mode = this.hooks.modeId(this.settings.permissionMode) !== update.currentModeId ? MODES_WITHOUT_PLAN.find((m) => this.hooks.modeId(m) === update.currentModeId) : undefined
      if (mode) { this.settings = { ...this.settings, permissionMode: mode }; this.options.onModeChanged?.(mode) }
      return
    }
    if (update.sessionUpdate === "available_commands_update") {
      this.commands = new Set(update.availableCommands.map((c) => c.name.trim().toLowerCase()))
      this.hooks.learnCommands?.(this.dir, update.availableCommands)
      if (this.live && this.turn?.compacts && this.turn.prompting && !this.turn.compactionId && !this.turn.acpCompaction && this.commands.has("compact")) this.beginCompaction(this.turn)
      return
    }
    if (update.sessionUpdate === "compaction_update" || update.sessionUpdate === "compaction_summary_chunk") {
      if (this.turn) { this.turn.acpCompaction = true; if (this.turn.compactionId) { this.emit({ kind: "items.remove", ids: [this.turn.compactionId] }); this.turn.compactionId = undefined } }
      if (update.sessionUpdate === "compaction_update" && update.status === "completed" && !this.metaInstructed && this.options.tools) this.instruct = true
    }
    const sent = callOf(update)
    if (sent) this.endRequest(sent)
    // A subagent's call is no step of this thread, and says nothing about the reply. Its transcript has the step.
    if (sent && isChildToolCall(sent.toolCallId)) return this.goOn(update)
    if (!this.turn && this.hooks.background && opensTurn(update)) this.selfStart()
    for (const event of this.mapper.map(update, Date.now())) {
      if (event.kind === "context") {
        if (event.reading) void this.emitContext(event.reading)
        else { this.contextGen++; this.transcriptUsage?.reader.clearLast(); this.emit(event) }
      } else this.emit(event)
    }
    if (sent && this.live) {
      const call = this.mapper.call(sent.toolCallId)
      if (call) { this.noteCommand(call); this.subagents.onToolCall(call, this.live.sessionId) }
    }
    const turn = this.turn
    if (!turn) return this.goOn(update)
    if (isOutput(update)) turn.producedOutput = true
    turn.after?.take(update, turn.prompting)
    const endsReply = this.hooks.background?.endsReply(update)
    if (endsReply && !turn.prompting) this.mapper.endReply()
    if (!turn.steers.empty) {
      if (endsReply && !turn.steersDue) turn.steers.lower()
      if (endsReply) { turn.steersDue = true; this.mapper.endReply() }
      else if (isOutput(update) && turn.steersDue) this.takeSteers(turn)
    }
    this.goOn(update)
  }
  private goOn(update: SessionUpdate) {
    if (!this.turn) return this.waitIdle()
    if (this.turn.prompting) this.turn.silence?.take(update)
    this.wait(this.turn)
  }
  // agy gives up on a request after a while, and says so only by the end of the call that asked.
  private endRequest(call: Pick<ToolCall, "toolCallId" | "status">) {
    const open = hasEnded(call) ? this.requests.get(call.toolCallId) : undefined
    if (!open) return
    this.requests.settle(open, open.cancelled)
    if (call.status === "failed") this.emitItem({ type: "notice", id: `expired:${call.toolCallId}`, text: open.item.type === "permission" ? `Antigravity stopped waiting for your approval, so it skipped this: ${cutSummary(firstLine(open.item.detail))}` : "Antigravity stopped waiting for your answer to its question.", warning: true })
    this.answered(open)
  }

  private ask = (request: PermissionRequest): Promise<PermissionResponse> => {
    const own = this.hooks.allowsCometTool?.(request, this.settings.permissionMode, this.options.tools) ? permissionResponse(request, "allow") : undefined
    if (own && own !== CANCELLED) return Promise.resolve(own)
    if (this.hooks.isQuestion?.(request)) return this.hold({ item: questionItem(request), reply: (a) => questionResponse(request, a), cancelled: CANCELLED })
    const tools = this.options.tools
    return this.hold({ item: permissionItem(request, this.hooks.tools, tools), permit: (a) => permissionResponse(request, a, tools), cancelled: CANCELLED })
  }
  private elicit = (request: ElicitationRequest): Promise<ElicitationResponse> => {
    const form = this.hooks.readForm?.(request), id = request.toolCallId || crypto.randomUUID()
    return !form ? Promise.resolve(FORM_DECLINED) : this.hold({ item: { type: "question", id: `question:${id}`, requestId: id, questions: form.questions }, reply: (a) => (a ? form.respond(a) : FORM_CANCELLED), cancelled: FORM_CANCELLED })
  }
  private hold<Reply>(request: Omit<AcpRequest, "resolve">): Promise<Reply> {
    if (!this.turn && this.hooks.background) this.selfStart()
    if (this.turn?.steersDue && !isChildToolCall(request.item.requestId)) this.takeSteers(this.turn)
    const pending = this.requests.hold<Reply>(() => request)
    if (this.turn) this.wait(this.turn)
    return pending
  }
  // The agent replies after a request of its own. A subagent's request says nothing about that reply.
  private answered({ item }: AcpRequest) { if (!this.turn) return; if (!isChildToolCall(item.requestId)) this.turn.after?.answered(); if (this.turn.prompting) this.turn.silence?.restart(); this.wait(this.turn) }
  // A request that waits for the user holds the turn with no limit.
  private wait(turn: Turn) {
    if (this.turn !== turn || turn.prompting || !turn.after) return
    const stopping = this.stop.pending
    if (!stopping && this.requests.waiting) return turn.after.clear()
    turn.after.wait(stopping, () => { const f = stopping ? undefined : turn.check?.(); if (!this.resumes(turn, f)) this.conclude(turn, stopping, f) })
  }

  private finish(turn: Turn, stopReason: StopReason, prompt: number) {
    if (this.turn !== turn || prompt !== turn.prompts) return
    turn.prompting = false; turn.silence?.clear()
    if (stopReason === "cancelled" && !this.stop.pending) { turn.exitWait = setTimeout(() => this.conclude(turn, true), CANCEL_EXIT_GRACE_MS); return }
    const stopped = this.stop.pending
    if (!stopped) this.takeSteers(turn)
    const failure = stopped ? undefined : turn.check?.(stopReason), unfinished = UNFINISHED_STOPS[stopReason]
    if (this.resumes(turn, failure)) return
    if (!stopped && !failure && !unfinished && turn.after && (turn.after.holds() || turn.after.pending() || this.childAsks())) {
      this.emitAll(this.mapper.finish(Date.now())); turn.after.promptAnswered()
      turn.check = this.live ? this.hooks.watchPrompt?.(this.live.sessionId, turn.check) : undefined
      return this.wait(turn)
    }
    this.conclude(turn, stopped, failure, unfinished)
  }
  private resumes(turn: Turn, failure: PromptFailure | undefined): boolean {
    if (!failure?.resumeWith || turn.resumed || !this.live) return false
    turn.resumed = true
    if (failure.repeats) this.emitAll(this.mapper.dropText(failure.repeats))
    this.emitAll(this.mapper.finish(Date.now()))
    this.emitItem({ type: "notice", id: crypto.randomUUID(), text: `${failure.message}\nComet asked the agent to go on.`, warning: true })
    void this.prompt(turn, this.live, failure.resumeWith, [])
    return true
  }
  private beginCompaction(turn: Turn) {
    turn.compactionId = `compaction:${turn.id}`; turn.compactionPreTokens = this.mapper.takeLastTokens()
    this.emitItem(compactionItem(turn.compactionId, "running", turn.compactionPreTokens))
  }
  private settleCompaction(turn: Turn, outcome: "stopped" | "failed" | "done") {
    this.emitAll(this.mapper.endCompactions(outcome === "failed" ? "failed" : "stopped"))
    const clear = () => { turn.compactionId = turn.compactionPreTokens = undefined }
    if (outcome !== "done") { if (turn.compactionId) this.emitItem(compactionItem(turn.compactionId, outcome, turn.compactionPreTokens)); return clear() }
    if (turn.acpCompaction) return
    const checked = turn.compactionCheck?.()
    if (checked?.compacted === true || ((!checked || !checked.readable) && turn.compacts && !!this.commands?.has("compact") && !turn.producedOutput)) {
      this.emitItem(compactionItem(turn.compactionId ?? `compaction:${turn.id}`, "done", this.mapper.takeLastTokens(true) ?? turn.compactionPreTokens))
      this.contextGen++; this.transcriptUsage?.reader.clearLast(); this.emit({ kind: "context", reading: null })
      if (!this.metaInstructed && this.options.tools) this.instruct = true
    } else if (turn.compactionId) this.emit({ kind: "items.remove", ids: [turn.compactionId] })
    clear()
  }

  private conclude(turn: Turn, stopped: boolean, failure?: PromptFailure, unfinished?: string) {
    if (this.turn !== turn) return
    if (failure?.repeats) this.emitAll(this.mapper.dropText(failure.repeats))
    const problem = failure?.message ?? unfinished
    if (!stopped) this.emitAll(this.mapper.endTools("failed", problem === undefined))
    this.settleCompaction(turn, stopped ? "stopped" : problem !== undefined ? "failed" : "done")
    if (problem) this.emitItem(errorItem(problem))
    this.endTurn(turn, { isError: problem !== undefined, stopped })
  }
  // An agent that answered with an error is still alive, so only calls it never started end.
  private fail(turn: Turn, error: unknown) {
    if (this.turn !== turn) return
    const signIn = this.signInProblem ?? (error instanceof RpcError && error.code === AUTH_REQUIRED ? this.hooks.signedOut() : undefined)
    this.signInProblem = undefined
    if (signIn) {
      this.exitReason = signIn
      // The connection reports its end at once, and the process only later, after the subagents below have stopped.
      if (this.live) this.live.connection.close(); else this.process?.close()
    }
    this.emitAll(this.mapper.endTools("failed", error instanceof RpcError && !signIn))
    this.settleCompaction(turn, "failed"); this.subagents.stopRunning()
    this.emitItem(errorItem(signIn ?? error))
    this.endTurn(turn)
  }
  private endTurn(turn: Turn, result?: { readonly isError: boolean; readonly stopped: boolean }) {
    turn.steers.returnToQueue(); const now = Date.now()
    if (result?.stopped) { this.emitAll(this.mapper.endTools("stopped")); this.clearTurnCommands(turn.id); this.settleCompaction(turn, "stopped"); this.subagents.stopRunning(now) }
    else if (this.live) this.subagents.sync(this.live.sessionId, now)
    this.emitAll(this.mapper.finish(now))
    if (result) this.emitItem({ type: "result", id: resultId(turn.id), durationMs: now - turn.start, isError: result.isError, ...(result.stopped ? { stopped: true } : {}) })
    this.clearTurn()
    this.mapper.clearClosed()
    this.list(this.commandsRunning.values())
    if (turn.after) this.nextCheck = this.live ? this.hooks.watchPrompt?.(this.live.sessionId) : undefined
    this.emit({ kind: "status", busy: false }); this.waitIdle()
  }
  // A subagent works on after the prompt answers, and Comet does not know one that a subagent started.
  private childAsks() { return !!this.requests.find(({ item }) => isChildToolCall(item.requestId)) }
  private async emitContext(reading: ContextReading) {
    const gen = ++this.contextGen
    const extra = await this.readTranscriptUsage().catch(() => undefined)
    if (this.closed || gen !== this.contextGen) return
    const model = extra?.model ? this.hooks.modelName?.(extra.model) ?? extra.model : this.pickedName()
    this.emit({ kind: "context", reading: { ...reading, ...extra, ...(model ? { model } : {}) } })
  }
  private readTranscriptUsage() {
    const sid = this.live?.sessionId
    if (!sid) return Promise.resolve(undefined)
    if (this.transcriptUsage?.sessionId !== sid) { const reader = TranscriptUsageReader.forSession(sid); if (!reader) return Promise.resolve(undefined); this.transcriptUsage = { sessionId: sid, reader } }
    return this.transcriptUsage.reader.read()
  }
}
