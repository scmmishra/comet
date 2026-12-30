import { isSlashCommand, PERMISSION_MODES, type AgentId, type AgentInfo, type PermissionMode, type Question, type RunSettings, type ThreadEvent } from "@comet/protocol"
import { IDLE_CLOSE_MS, type CallMeta } from "../engine/driver"
import { currentBranch } from "../engine/git/space"
import { createWorktree } from "../engine/git/worktrees"
import type { McpGateway, McpLease } from "../engine/mcp/gateway"
import { mcpGatewayTools } from "../engine/mcp/meta-tools"
import type { ToolSessions } from "../engine/mcp/sessions"
import type { ToolGroup } from "../engine/mcp/tool"
import type { Agents } from "../engine/registry"
import { isProjectFolder } from "../engine/project/project-path"
import { questionKey } from "../engine/requests"
import { notReady, resolveRunAgent } from "../engine/run"
import type { MirroredThreadMeta } from "../engine/store"
import { SubagentTracker } from "../engine/subagents"
import { isInside } from "../platform/checkouts"
import { errorMessage } from "../platform/errors"
import { readAnswer, readBackgroundWait, readCancel, readDelegate, readRead, readSend, readStatus, readSubmit, readWait, type DelegateInput, type ReadInput } from "./input"
import { newsAbout, pointerNews, questionNews, reportNews, stopNews, type TaskNews } from "./news"
import { withOutputAsk, type OutputAsk } from "./output"
import { resultText, threadPage } from "./page"
import { forSubagent, reports, taskEntry, taskResults, taskStatus, type LiveTask, type TaskStatus } from "./status"
import { savedSubagent } from "./subagent"
import { DelegatedTask, runKey, type RunReport, type StopCause, type StopNote, type TasksUnder, type WaitEnd } from "./task"
import { BACKGROUND_WAIT, CHILD_INSTRUCTION, DELEGATE, DELEGATE_TOOLS, INSTRUCTIONS, LIST_AGENTS, NO_COMMAND_MATCHED, SUBMIT_INSTRUCTIONS, SUBMIT_OUTPUT, TASK_ANSWER, TASK_CANCEL, TASK_READ, TASK_SEND, TASK_STATUS, TASK_WAIT, WAIT_INSTRUCTIONS } from "./tools"

const WAKE_BYTES = 16_000
const TASKS_NAMED = 10

export interface DelegationHost {
  readonly threadId: string; readonly project: string; readonly escapesMidPromptSlashCommands?: boolean
  /** Set on a task that hosts tasks. The user writes it no message, and its parent may write none soon, so Comet sends it a notice when the user stops one of its tasks. */
  readonly isTask?: true
  /** Set on a task that hosts tasks: the project of the thread at the top, whose MCP settings apply to every task under it. */
  readonly mcpProject?: string
  /** The subagents of the thread's own agent. Without it, every call counts as the agent's. */
  readonly subagents?: { callerOf(meta: CallMeta): string | undefined; runs(id: string): boolean }
  settings(): RunSettings; emit(event: ThreadEvent): void
  /** A task at any depth under the thread ended a run. */
  taskEnded(): void
  /** Passes the news to the thread's agent. The host calls `told` once the turn that took it is over. */
  wake(news: TaskNews): void
}
export interface Handoffs extends TasksUnder {
  readonly tools: ToolGroup
  /** The user's Stop on the thread. `turnRuns` says whether the thread's own turn runs, whose end `stopOver` then tells. */
  stop(turnRuns: boolean): void
  /** A subagent of the thread's own agent ended. The agent then gets the results the subagent left unread, unless something stopped it. */
  subagentEnded(id: string, stopped: boolean): void
}
export interface DelegationOptions {
  /** Without it, a task's session opens with no Comet tools. */
  readonly tools?: Pick<ToolSessions, "open">
  /** Without it, a task gets no external MCP servers. */
  readonly gateway?: McpGateway
  readonly idleMs?: number
}
interface ThreadTasks {
  readonly host: DelegationHost; readonly tracker: SubagentTracker
  /** The ids of the live tasks it launched. They report to it, and close with it. */
  readonly launched: Set<string>
  /** The calls that make a worktree now, by their `clientRequestId`. */
  readonly making: Map<string, Promise<void>>
  /** How often the thread's tasks were stopped or closed. */
  halts: number
  /** The subagents of the thread's own agent that the user stopped, until they end. */
  readonly stopped: Set<string>
  /** The subagent of the thread's own agent that wrote a task its last message, by the task's id. */
  readonly askedBy: Map<string, string>
  /** The results that wait for such a subagent to read them. */
  held: readonly { readonly caller: string; readonly task: string; readonly run: number; tell(): void }[]
  /** Why the thread can start no task now. */
  refusal?: string | undefined
}

export class Delegations {
  // Every live task of this core by its id, so one can be reached whichever thread or task it is under.
  private readonly live = new Map<string, DelegatedTask>()

  constructor(private readonly agents: Pick<Agents, "get" | "all" | "info" | "store">, private readonly options: DelegationOptions = {}) {}

  open(host: DelegationHost): Handoffs {
    const thread: ThreadTasks = { host, tracker: new SubagentTracker(host.emit), launched: new Set(), making: new Map(), halts: 0, stopped: new Set(), askedBy: new Map(), held: [] }
    const all = () => [...thread.launched].map((id) => this.live.get(id)!)
    const stopAll = (cause: StopCause | undefined, refuse: boolean) => {
      thread.halts++
      if (refuse) thread.refusal = `Nothing was started: ${cause?.by === "user" ? "the user stopped this thread" : "this task was stopped"}.`
      for (const t of all()) t.stop(cause)
    }
    return {
      tools: {
        instructions: INSTRUCTIONS, tools: DELEGATE_TOOLS,
        call: async (name, input, signal, meta) => {
          const caller = callerOf(host, meta), answer = await this.answer(thread, name, input, signal, caller)
          return { text: resultText(caller ? forSubagent(answer) : answer) }
        },
      },
      answerPermission: (id, reply) => all().some((t) => t.answerPermission(id, reply) || t.tasks.answerPermission(id, reply)),
      answerQuestion: (id, answers) => all().some((t) => t.answerQuestion(id, answers) || t.tasks.answerQuestion(id, answers)),
      pending: () => all().flatMap((t) => [...t.pending, ...t.tasks.pending()]),
      running: () => all().some((t) => t.running || t.tasks.running()),
      idle: () => all().every((t) => t.idle),
      stopAll,
      stop: (turnRuns) => stopAll({ by: "user" }, turnRuns),
      stopOver: () => { thread.refusal = undefined },
      stopNote: (named) => this.stopNote(thread, named),
      told: (id, reached) => this.told(id, reached),
      followMode: async () => { await Promise.all(all().map((t) => t.followParent().finally(() => t.tasks.followMode()))) },
      stopTask: (id) => {
        if (!host.subagents?.runs(id)) return (thread.launched.has(id) && this.stopLive(id, { by: "user", alone: true })) || all().some((t) => t.tasks.stopTask(id))
        // The subagent is the agent's own, so its driver stops it. The tasks it started stop here.
        thread.stopped.add(id)
        for (const { id: task, task: saved } of this.tasks(thread)) if (saved?.startedBy === id) this.stopLive(task, { by: "user" })
        return false
      },
      subagentEnded: (id, stopped) => {
        const left = thread.held.filter(({ caller }) => caller === id)
        thread.stopped.delete(id)
        thread.held = thread.held.filter(({ caller }) => caller !== id)
        if (!stopped) for (const { task, run, tell } of left) if (!this.agents.store.getTaskRun(task, run)?.delivered) tell()
      },
      close: () => { thread.halts++; for (const t of all()) t.close() },
    }
  }

  running = (id: string) => this.live.get(id)?.running ?? false

  /** Closes every live task under a thread, at any depth. A thread that is deleted takes them with it. */
  closeUnder(threadId: string) { for (const { id } of this.agents.store.tasksUnder(threadId)) this.live.get(id)?.close() }

  /** The tasks that work in a folder now, each with the thread at the top of its tree. One whose run has ended stays live for a while, or while a command it left runs, and does not count. */
  workingIn(folder: string): { readonly title: string; readonly threadId: string }[] {
    const { store } = this.agents, topOf = (id: string): string => { const above = store.getThreadById(id)?.parentThreadId; return above ? topOf(above) : id }
    return this.liveIn(folder).filter((t) => t.running).map(({ id }) => ({ title: store.getThreadById(id)?.title ?? id, threadId: topOf(id) }))
  }
  closeIn(folder: string) { for (const t of this.liveIn(folder)) t.close() }
  private liveIn(folder: string) { return [...this.live.values()].filter((t) => isInside(folder, t.project)) }

  private answer(thread: ThreadTasks, name: string, input: Record<string, unknown>, signal: AbortSignal, caller: string | undefined): unknown {
    switch (name) {
      case LIST_AGENTS.name: return { agents: this.agents.all().flatMap((a) => listed(this.agents.info(a.id))) }
      case DELEGATE.name: return this.delegate(thread, readDelegate(input), signal, caller)
      case TASK_STATUS.name: return this.status(thread, readStatus(input))
      case TASK_WAIT.name: return this.wait(thread, readWait(input), signal)
      case TASK_SEND.name: return this.send(thread, readSend(input), caller)
      case TASK_READ.name: return this.page(thread, readRead(input))
      case TASK_ANSWER.name: return this.answerTask(thread, readAnswer(input))
      case TASK_CANCEL.name: return this.cancel(thread, readCancel(input))
      default: throw new Error(`Comet has no tool called "${name}".`)
    }
  }

  private stopNote(thread: ThreadTasks, named?: ReadonlySet<string>): StopNote | undefined {
    const { store } = this.agents, tasks = this.tasks(thread), results = taskResults(store, tasks)
    const stopped = tasks.filter((row) => { const { result } = results(row); return result?.stoppedBy === "user" && !result.delivered && !named?.has(runKey(row.id, result.run)) })
    if (!stopped.length) return undefined
    return { text: writtenFor(thread.host, stoppedNote(stopped)), runs: stopped.map(({ id, task }) => runKey(id, task!.run)), told: (reached) => { for (const { id, task } of stopped) store.markTaskRunDelivered(id, task!.run, reached) } }
  }

  private told(newsId: string, reached: boolean) {
    const about = newsAbout(newsId)
    if (!about) return
    const { task, run, question } = about
    if (run !== undefined) this.agents.store.markTaskRunDelivered(task, run, reached)
    if (question !== undefined) this.live.get(task)?.hear(question, reached)
  }

  private delegate(thread: ThreadTasks, asked: DelegateInput, signal: AbortSignal, caller: string | undefined): TaskStatus | Promise<TaskStatus> {
    refuseIfStopping(thread, caller)
    const { clientRequestId: requestId } = asked
    const repeated = requestId ? this.tasks(thread).find((row) => row.task?.requestId === requestId) : undefined
    if (repeated) return this.read(thread, repeated.id)
    const making = requestId ? thread.making.get(requestId) : undefined
    if (making) return making.then(() => this.delegate(thread, asked, signal, caller))
    return asked.isolation === "worktree" ? this.startApart(thread, asked, signal, caller) : this.start(thread, asked, { project: thread.host.project }, signal, caller)
  }

  private async startApart(thread: ThreadTasks, asked: DelegateInput, signal: AbortSignal, caller: string | undefined): Promise<TaskStatus & { readonly warning?: string }> {
    const { host, making, halts } = thread, { clientRequestId: requestId } = asked, { promise, resolve } = Promise.withResolvers<void>()
    // `delegate` runs without asking the user, and Comet makes the worktree itself, outside the agent's own prompts.
    if (["plan", "default"].includes(host.settings().permissionMode)) throw new Error('Comet did not make a worktree: this thread asks the user before every change, and making one creates a branch and runs the repo\'s checkout hook. Delegate with isolation "shared", or ask the user to change the permission mode.')
    // An agent that cannot run must not leave a worktree behind.
    this.target(host, asked)
    if (requestId) making.set(requestId, promise)
    let made: string | undefined, warning: string | undefined
    try {
      made = await createWorktree(host.project, asked.title, (detail) => { warning = `The worktree was made, but the repo’s post-checkout hook failed in it: ${detail}` })
      const branch = await currentBranch(made)
      if (thread.halts !== halts) throw new Error("The task was not started, since the thread that delegates it was stopped first.")
      refuseIfStopping(thread, caller)
      const started = Promise.resolve(this.start(thread, asked, { project: made, ...(branch ? { branch } : {}) }, signal, caller))
      return warning ? started.then((status) => ({ ...status, warning })) : started
    } catch (error) {
      throw made ? new Error(`${errorMessage(error)} The worktree made for it stays, at ${made}.`) : error
    } finally {
      if (requestId) making.delete(requestId)
      resolve()
    }
  }

  private start(thread: ThreadTasks, asked: DelegateInput, place: Pick<MirroredThreadMeta, "project" | "branch">, signal: AbortSignal, caller: string | undefined): TaskStatus | Promise<TaskStatus> {
    const { host } = thread, { store } = this.agents, { title, clientRequestId: requestId } = asked, target = this.target(host, asked), { driver, info, settings } = target
    const prompt = asked.role && asked.role !== "general" ? `Act as the ${asked.role} sub-agent for this task.\n\n${asked.task}` : asked.task
    const { model, effort } = settings
    const id = store.createThread({ ...place, agent: info.id, title, parentThreadId: host.threadId, task: { model, ...(effort ? { effort } : {}), ...(asked.role ? { role: asked.role } : {}), prompt, run: 0, startedAt: Date.now(), ...(requestId ? { requestId } : {}), ...(caller ? { startedBy: caller } : {}) } })
    // A repeat with the same `clientRequestId` must start the task a failed call did not, so no row is left.
    try {
      const task = this.launch(thread, target, store.getThreadById(id)!)
      if (caller) thread.askedBy.set(id, caller)
      const result = asked.mode === "wait" && !signal.aborted ? this.nextResult(thread, task, id, asked.timeoutMs, signal) : undefined
      task.send(messageFor(driver, prompt, asked.outputSchema), "auto", asked.outputSchema)
      return result ?? this.read(thread, id)
    } catch (error) { store.deleteById(id); throw error }
  }

  private async send(thread: ThreadTasks, { task: id, message, mode, clientRequestId: requestId, outputSchema }: ReturnType<typeof readSend>, caller: string | undefined) {
    refuseIfStopping(thread, caller)
    const { live } = this, { halts } = thread, row = this.find(thread, id), found = live.get(id)
    const state = () => { const { run, status, next } = this.statusOf(this.find(thread, id), live.get(id)); return { run, status, ...(caller && next ? { next } : {}) } }
    if (requestId && found?.taken.has(requestId)) return { task: id, ...state() }
    const task = found ?? this.reopen(thread, row)
    if (requestId) task.taken.add(requestId)
    try {
      await task.followParent({ message: true })
      if (live.get(id) !== task) throw new Error(`Nothing was sent: the session of task ${id} closed first.`)
      if (thread.halts !== halts) throw new Error(`Nothing was sent: the thread that delegated task ${id} was stopped first.`)
      refuseIfStopping(thread, caller)
      const sent = task.send(messageFor(this.agents.get(row.agent!), message, outputSchema), mode, outputSchema)
      if (caller) thread.askedBy.set(id, caller); else thread.askedBy.delete(id)
      return { task: id, ...state(), ...sent }
    } catch (error) {
      if (requestId) task.taken.delete(requestId)
      if (!found && !task.running) task.close()
      throw error
    }
  }

  private reopen(thread: ThreadTasks, row: MirroredThreadMeta) {
    const { agent, task } = row, { model, effort } = task!
    return this.launch(thread, this.target(thread.host, { agent, model, effort }), row)
  }

  private launch(thread: ThreadTasks, { driver, info, settings, modelName, permissionMode }: ReturnType<Delegations["target"]>, row: MirroredThreadMeta): DelegatedTask {
    const { id, title, project, nativeSessionId: resume, task: saved } = row
    if (!isProjectFolder(project)) throw new Error(`The message was not sent, since the task’s folder ${project} is gone.`)
    const { host, tracker, launched } = thread, { store } = this.agents, { live } = this, { gateway, idleMs = IDLE_CLOSE_MS } = this.options, mcpProject = host.mcpProject ?? host.project, lease: McpLease = { settings: mcpProject, dir: project }, tell = ({ id, text }: TaskNews) => host.wake({ id, text: writtenFor(host, text) })
    const shownLine = (what: string) => `Comet: The ${info.name} subagent “${title}” ${what}.`
    const tasks = this.open({
      threadId: id, project, isTask: true, mcpProject, escapesMidPromptSlashCommands: driver.escapesMidPromptSlashCommands, emit: host.emit,
      // The thread may be in plan mode, which this task's agent may not have, but one under it may.
      settings: () => ({ ...task.settings, permissionMode: [permissionMode(), host.settings().permissionMode].reduce(lower, task.settings.permissionMode) }),
      wake: (news) => task.wake(news), taskEnded: () => { task.taskEnded(); host.taskEnded() },
    })
    const endNews = (report: RunReport) => {
      const { run, status, cause } = report
      if (reports(status)) return (pointsToResult(report) ? pointerNews : reportNews)(id, run, wakeReport(id, title, report), shownLine(status === "completed" ? "finished" : "failed"))
      return host.isTask && cause?.by === "user" ? stopNews(id, run, stopNotice(id, title), shownLine("was stopped")) : undefined
    }
    // A task gets none of the tools that need a tab.
    const groups = [{ ...tasks.tools, instructions: `${tasks.tools.instructions}\n${CHILD_INSTRUCTION}` }, ...(gateway ? [mcpGatewayTools(gateway, lease)] : []), ...(driver.features.includes("background-wake") ? [waitTools(() => task)] : []), submitTools(() => task)]
    const tools = this.options.tools?.open(groups)
    if (!tracker.has(id)) tracker.restore(savedSubagent(store, row, host.isTask ? undefined : host.threadId))
    const task: DelegatedTask = new DelegatedTask({ id, run: saved!.run, driver, project, settings, modelName, tasks, idleMs, ...(resume ? { resume } : {}), ...(tools ? { tools: tools.server } : {}) }, store, tracker, {
      permissionMode, closed: () => { live.delete(id); launched.delete(id); tools?.close(); gateway?.release(lease) }, request: (item) => host.emit({ kind: "item", item }),
      asked: (requestId) => tell(questionNews(id, requestId, questionNotice(id, title), shownLine("asked a question"))),
      ended: (report) => {
        const news = report.returned ? undefined : endNews(report)
        const caller = thread.askedBy.get(id)
        // The subagent reads the result with a tool. The main agent would only have to pass it on.
        if (news && caller && host.subagents?.runs(caller)) thread.held = [...thread.held, { caller, task: id, run: report.run, tell: () => tell(news) }]
        else if (news) tell(news)
        host.taskEnded()
      },
    })
    live.set(id, task); launched.add(id)
    return task
  }

  private target(host: DelegationHost, asked: Pick<DelegateInput, "agent" | "model" | "effort">) {
    const parent = host.settings(), own = asked.agent ? undefined : parent, id = (asked.agent ?? parent.agent) as AgentId, found = this.agents.info(id)
    if (!found) throw new Error(`Comet runs no agent called "${id}". Call list_agents to see the agents it runs.`)
    if (found.state !== "ready") throw new Error(`${notReady(found)} The user can set it up in Comet's Settings, under Agents.`)
    const { agent: driver, info, model, effort: chosen } = resolveRunAgent(this.agents, id, asked.model ?? own?.model, asked.effort)
    // The model asked for may not take the parent's effort.
    const effort = chosen ?? (own?.effort && model.efforts.includes(own.effort) ? own.effort : undefined)
    const permissionMode = () => narrowed(host.settings().permissionMode, model.permissionModes)
    const settings: RunSettings = { agent: info.id, model: model.value, ...(effort ? { effort } : {}), permissionMode: permissionMode() }
    return { driver, info, settings, permissionMode, modelName: model.runs ?? model.label }
  }

  private status(thread: ThreadTasks, { task: id, run }: ReturnType<typeof readStatus>) {
    if (id) return run ? this.readRun(thread, id, run) : this.read(thread, id)
    const tasks = this.tasks(thread), results = taskResults(this.agents.store, tasks)
    return { tasks: tasks.map((row) => taskEntry(row, results(row), this.live.get(row.id))) }
  }

  private wait(thread: ThreadTasks, { task: id, timeoutMs }: ReturnType<typeof readWait>, signal: AbortSignal): TaskStatus | Promise<TaskStatus> {
    this.find(thread, id)
    const task = this.live.get(id)
    return task?.running && !task.pending.length ? this.nextResult(thread, task, id, timeoutMs, signal) : this.read(thread, id, { timedOut: false, gaveUp: signal.aborted })
  }

  private page(thread: ThreadTasks, { task: id, before, ...asked }: ReadInput) {
    const { status } = this.statusOf(this.find(thread, id), this.live.get(id))
    return threadPage({ task: id, status }, this.agents.store.itemsNewestFirst(id, before), asked)
  }

  private answerTask(thread: ThreadTasks, { task: id, requestId, answers }: ReturnType<typeof readAnswer>) {
    this.find(thread, id)
    const task = this.live.get(id), asked = task?.pending.find((request) => request.requestId === requestId)
    if (!task || !asked) throw new Error("That question is no longer pending. It was answered or dismissed.")
    if (asked.type === "permission") throw new Error("task_answer cannot answer a permission prompt. The user answers it in Comet.")
    checkAnswers(asked.questions, answers)
    task.answerQuestion(requestId, answers)
    return this.read(thread, id)
  }

  private cancel(thread: ThreadTasks, { task: id, reason }: ReturnType<typeof readCancel>) {
    const row = this.find(thread, id)
    return { task: id, status: this.stopLive(id, reason ? { by: "agent", reason } : undefined) ? "cancel_requested" : this.statusOf(row, undefined).status }
  }

  /** Says whether the task or one under it ran. One that did not is stopped too, since a background command can still wake its agent. */
  private stopLive(id: string, cause: StopCause | undefined): boolean {
    const task = this.live.get(id), ran = !!task && (task.running || task.tasks.running())
    task?.stop(cause)
    return ran
  }

  private tasks({ host }: ThreadTasks) { return this.agents.store.listTasks(host.threadId) }
  private find(thread: ThreadTasks, id: string): MirroredThreadMeta {
    const tasks = this.tasks(thread), row = tasks.find((t) => t.id === id)
    if (row) return row
    const known = namedTasks(tasks)
    throw new Error(`Task ${id} is not a task of this thread. Only the thread that delegated a task can use the task tools on it.${known ? `\n\nThis thread's tasks:${known}` : " This thread has no tasks."}`)
  }
  private statusOf(row: MirroredThreadMeta, live: LiveTask | undefined, options?: Parameters<typeof taskStatus>[3]) { return taskStatus(row, taskResults(this.agents.store, [row])(row), live, options) }
  /** The status a tool returns. The agent has then seen the result or the questions in it, unless it gave up on the call. */
  private read(thread: ThreadTasks, id: string, { timedOut: waitTimedOut, gaveUp }: WaitEnd = { timedOut: false, gaveUp: false }): TaskStatus {
    const row = this.find(thread, id), task = this.live.get(id), status = this.statusOf(row, task, { waitTimedOut })
    if (gaveUp) return status
    if (!task?.running) this.agents.store.markTaskRunDelivered(id, row.task!.run)
    for (const { requestId } of status.pendingQuestions ?? []) task?.hear(requestId, true)
    return status
  }
  private readRun(thread: ThreadTasks, id: string, run: number): TaskStatus {
    const { store } = this.agents, row = this.find(thread, id), task = row.task!
    if (run === task.run) return this.read(thread, id)
    if (run > task.run) throw new Error(`Run ${run} of task ${id} has not started. Its latest run is ${task.run}.`)
    const result = store.getTaskRun(id, run)
    if (!result) throw new Error(`Comet has no result of run ${run} of task ${id}. Read what the task said in it with task_read.`)
    store.markTaskRunDelivered(id, run)
    return taskStatus({ ...row, task: { ...task, run } }, { result, unread: [] }, undefined)
  }
  private nextResult(thread: ThreadTasks, task: DelegatedTask, id: string, ms: number, signal: AbortSignal) { return task.wait(ms, signal, (end) => this.read(thread, id, end)) }
}

/** One the thread does not show, such as a subagent that Claude Code hides, counts as the agent itself. */
function callerOf({ subagents }: DelegationHost, meta: CallMeta | undefined): string | undefined {
  const id = meta && subagents?.callerOf(meta)
  return id && subagents?.runs(id) ? id : undefined
}

function refuseIfStopping({ refusal, host, stopped }: ThreadTasks, caller: string | undefined) {
  if (refusal) throw new Error(refusal)
  if (caller && (stopped.has(caller) || !host.subagents?.runs(caller))) throw new Error("Nothing was started: this subagent was stopped.")
}

function waitTools(task: () => DelegatedTask): ToolGroup {
  return {
    instructions: WAIT_INSTRUCTIONS, tools: [BACKGROUND_WAIT],
    call: async (_, input) => {
      const { taskIds, waiting } = readBackgroundWait(input), matched = task().setAwaited(taskIds, waiting)
      return { text: matched.length ? resultText({ matched, unmatched: taskIds.filter((id) => !matched.includes(id)) }) : NO_COMMAND_MATCHED }
    },
  }
}

const submitTools = (task: () => DelegatedTask): ToolGroup => ({
  instructions: SUBMIT_INSTRUCTIONS, tools: [SUBMIT_OUTPUT],
  call: async (_, input) => { task().submitOutput(readSubmit(input)); return { text: "The output is saved." } },
})

const namedTasks = (tasks: readonly MirroredThreadMeta[]) => tasks.slice(0, TASKS_NAMED).map((t) => `\n- ${t.id} (${t.title})`).join("")

function stoppedNote(stopped: readonly MirroredThreadMeta[]): string {
  const more = stopped.length - TASKS_NAMED
  return `Note: The user stopped these delegated tasks before they finished. They will not report back on their own. Check them with task_status, and start one again only if the user still wants it:${namedTasks(stopped)}${more > 0 ? `\nAnd ${more} more.` : ""}`
}

const tooLong = (text: string) => Buffer.byteLength(text) > WAKE_BYTES
/** Whether the report of a run leaves out a part of its result, which the agent must read with task_status. */
const pointsToResult = ({ text, hasOutput }: RunReport) => hasOutput || tooLong(text)

function wakeReport(id: string, title: string, { run, status, text, hasOutput, leftRunning }: RunReport): string {
  const body = tooLong(text) ? `The result is too long to send here. Read it with task_status, task ${id}, run ${run}.` : text
  return `Task ${id} (${title}) ended${run > 1 ? ` run ${run}` : ""} [${status}].${hasOutput ? `\n\nThe run returned an output. Read it with task_status, task ${id}, run ${run}.` : ""}\n\n${body}${leftRunning.length ? `\n\nStill running in the task: ${leftRunning.join(", ")}.` : ""}`
}

const questionNotice = (id: string, title: string) =>
  `Task ${id} (${title}) is blocked on a question and cannot continue until it is answered. Read it with task_status, task ${id}. Answer it with task_answer when the answer follows from the task or the user's instructions; otherwise ask the user, then answer it. If it is no longer pending, it was answered or dismissed.`

const stopNotice = (id: string, title: string) =>
  `Task ${id} (${title}) was stopped by the user before it finished. It will not report back. Go on without it, or say in your report that it was stopped.`

function checkAnswers(questions: readonly Question[], answers: Readonly<Record<string, string>>) {
  const keys = questions.map(questionKey), named = (list: readonly string[]) => list.map((key) => `"${key}"`).join(", ")
  const wrong = Object.keys(answers).filter((key) => !keys.includes(key)), missing = keys.filter((key) => !Object.hasOwn(answers, key))
  if (wrong.length) throw new Error(`\`answers\` has a key that matches no question: ${named(wrong)}. The keys are: ${named(keys)}.`)
  if (missing.length) throw new Error(`\`answers\` must answer every question. Missing: ${named(missing)}.`)
}

function listed(info: AgentInfo | undefined) {
  if (!info || info.state === "checking") return []
  const models = info.models.map((m) => ({ model: m.value, name: m.runs ?? m.label, ...(m.efforts.length ? { efforts: m.efforts, ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}) } : {}) }))
  return [{ agent: info.id, name: info.name, ready: info.state === "ready", ...(info.state === "ready" ? { models } : { problem: info.problem ?? info.state }) }]
}
// agy runs a known slash command found anywhere in a prompt, so a task must not carry one.
const inertCommands = (task: string) => { const lead = isSlashCommand(task) ? /^\s*\S+/.exec(task)![0] : ""; return lead + task.slice(lead.length).replace(/(?<=^|\s)\/(?=[^\s/]+(?:\s|$))/gu, "/\u2060") }
const writtenFor = (reader: { readonly escapesMidPromptSlashCommands?: boolean }, text: string) => (reader.escapesMidPromptSlashCommands ? inertCommands(text) : text)
const messageFor = (reader: { readonly escapesMidPromptSlashCommands?: boolean }, text: string, ask: OutputAsk | undefined) => writtenFor(reader, ask ? withOutputAsk(text, ask) : text)
const lower = (one: PermissionMode, other: PermissionMode) => PERMISSION_MODES[Math.min(PERMISSION_MODES.indexOf(one), PERMISSION_MODES.indexOf(other))]!
/** A task never gets more than the user gave the thread. An agent without plan mode runs it as Supervised, where it asks before every change too. */
export const narrowed = (parent: PermissionMode, modes: readonly PermissionMode[]): PermissionMode =>
  PERMISSION_MODES.findLast((mode, rank) => rank <= PERMISSION_MODES.indexOf(parent) && modes.includes(mode)) ?? "default"
