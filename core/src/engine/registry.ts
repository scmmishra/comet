import { AGENTS, type AgentId, type AgentInfo, type AgentPatch, type CoreMessage, type ModelOption, type Skill } from "@comet/protocol"
import { errorMessage } from "../platform/errors"
import { NULL_PRESENTER, type CometToolPresenter, type Driver, type DriverHost, type DriverReading } from "./driver"
import { SessionRunner } from "./session"
import type { LoopStore } from "./store"
import { DEFAULT_USAGE_INTERVAL_MS } from "./usage"

type Send = (message: CoreMessage) => void
type AgentAction = "update" | "install" | "signIn"

const ACTIONS: Record<AgentAction, { readonly name: string; readonly state: AgentInfo["state"]; readonly stoppable: boolean; readonly run: (agent: Driver, signal: AbortSignal) => Promise<void> | undefined }> = {
  update: { name: "updater", state: "updating", stoppable: false, run: (agent) => agent.update?.() },
  install: { name: "installer", state: "installing", stoppable: true, run: (agent, signal) => agent.install?.(signal) },
  signIn: { name: "sign-in", state: "signing-in", stoppable: true, run: (agent, signal) => agent.signIn?.(signal) },
}

// The app asks each time its `/` list opens, and a read may start a process, as Claude Code's does.
const FRESH_MS = 30_000

// At most one read runs at a time for an agent in a folder. A failed read is not kept.
export class CommandLists {
  private readonly reads = new Map<string, { readonly list: Promise<Skill[] | null>; at?: number }>()

  of(agent: Driver, dir: string): Promise<Skill[] | null> {
    if (!agent.commands) return Promise.resolve([])
    const key = `${agent.id}\n${dir}`
    const last = this.reads.get(key)
    if (last && (last.at === undefined || Date.now() - last.at < FRESH_MS)) return last.list
    const read: { readonly list: Promise<Skill[] | null>; at?: number } = { list: agent.commands(dir) }
    this.reads.set(key, read)
    const failed = () => { if (this.reads.get(key) === read) this.reads.delete(key) }
    read.list.then((list) => (list ? (read.at = Date.now()) : failed()), failed)
    return read.list
  }

  forget() { this.reads.clear() }
}

export type AgentSettings = Omit<DriverHost, "publish" | "presenter" | "mirror">
export interface AgentsOptions { readonly store: LoopStore; readonly presenter?: CometToolPresenter; readonly modelsChanged?: () => void; readonly signedOutInspectMs?: number }

export class Agents {
  readonly store: LoopStore
  private readonly agents: ReadonlyMap<AgentId, Driver>
  private readonly known: Map<AgentId, AgentInfo>
  private readonly running = new Map<AgentId, { readonly action: AgentAction; readonly abort: AbortController }>()
  private readonly inspecting = new Map<AgentId, Promise<void>>()
  private readonly lastInspect = new Map<AgentId, number>()
  private inspected = false
  private closed = false
  private readonly commandLists = new CommandLists()

  constructor(private readonly broadcast: Send, settings: AgentSettings, makers: Partial<Record<AgentId, (host: DriverHost) => Driver>> = {}, private readonly options: AgentsOptions) {
    this.store = options.store
    const made = AGENTS.flatMap((id): Driver[] => {
      const make = makers[id]
      if (!make) return []
      const driver = make({ ...settings, presenter: options.presenter ?? NULL_PRESENTER, mirror: this.store, publish: (reading) => this.learnFromDriver(id, reading) })
      return [{ ...driver, open: (dir, emit, opts) => new SessionRunner((e, o) => driver.open(dir, e, o), emit, opts, this.store.recorder(id, dir, opts)) }]
    })
    this.agents = new Map(made.map((a) => [a.id, a]))
    this.known = new Map(made.map((a) => [a.id, { id: a.id, name: a.name, state: "checking", models: [], features: a.features }]))
  }

  get(id: AgentId): Driver {
    const agent = this.agents.get(id)
    if (!agent) throw new Error(`Comet does not run an agent called ${id}.`)
    return agent
  }

  all = (): readonly Driver[] => [...this.agents.values()]
  info = (id: AgentId) => this.known.get(id)
  forgetCommands = () => this.commandLists.forget()
  refreshUsage = () => {
    if (this.closed) return
    const now = Date.now(), interval = this.options.signedOutInspectMs ?? DEFAULT_USAGE_INTERVAL_MS
    for (const a of this.agents.values()) {
      if (this.known.get(a.id)?.state === "signed-out") {
        if (!this.running.has(a.id) && !this.inspecting.has(a.id) && now - (this.lastInspect.get(a.id) ?? 0) >= interval) {
          void this.inspect(a).then(() => { if (!this.closed && this.known.get(a.id)?.state === "ready") void a.refreshUsage().catch(() => undefined) })
        }
        continue
      }
      void a.refreshUsage().catch(() => undefined)
    }
  }
  close = () => {
    this.closed = true
    for (const { abort } of this.running.values()) abort.abort()
    this.running.clear()
    for (const a of this.agents.values()) a.close()
  }

  send(reply: Send) {
    reply({ type: "agents", agents: [...this.known.values()] })
    if (this.closed || this.inspected) return
    this.inspected = true
    for (const agent of this.agents.values()) void this.inspect(agent)
  }

  async commands(dir: string): Promise<Partial<Record<AgentId, Skill[] | null>>> {
    return Object.fromEntries(await Promise.all(this.all().map(async (agent) => [agent.id, await this.commandLists.of(agent, dir)] as const)))
  }

  async models(dir: string): Promise<Partial<Record<AgentId, readonly ModelOption[] | null>>> {
    return Object.fromEntries(await Promise.all(this.all().flatMap((agent) => (agent.models ? [agent.models(dir).then((models) => [agent.id, models] as const)] : []))))
  }

  async run(id: AgentId, action: AgentAction) {
    if (this.closed) return
    const agent = this.get(id), { name, state, run } = ACTIONS[action]
    if (!agent[action]) throw new Error(`${agent.name} has no ${name} Comet can run.`)
    if (this.running.has(id)) return
    const abort = new AbortController()
    this.running.set(id, { action, abort })
    this.learn(id, { state, problem: undefined })
    try { await run(agent, abort.signal) } catch (error) { if (!abort.signal.aborted) throw error } finally {
      if (!this.closed) {
        const priorInspect = this.inspecting.get(id)
        if (priorInspect) await priorInspect
      }
      this.running.delete(id)
      if (!this.closed) {
        if (this.known.get(id)?.signInLink) this.learn(id, { signInLink: undefined })
        await this.inspect(agent)
      }
    }
  }

  cancel(id: AgentId) {
    const running = this.running.get(id)
    if (running && ACTIONS[running.action].stoppable) running.abort.abort()
  }

  private inspect(agent: Driver): Promise<void> {
    if (this.closed) return Promise.resolve()
    this.lastInspect.set(agent.id, Date.now())
    const run = agent.inspect()
      .catch((error) => { if (!this.closed && !this.running.has(agent.id)) this.learn(agent.id, { state: "signed-out", problem: errorMessage(error) }) })
      .finally(() => { if (this.inspecting.get(agent.id) === run) this.inspecting.delete(agent.id) })
    this.inspecting.set(agent.id, run)
    return run
  }

  private learnFromDriver(id: AgentId, reading: DriverReading) {
    // An inspect started before an action must not clobber the action's state or problem.
    if (this.running.has(id) && reading.state !== undefined) return
    this.learn(id, reading)
  }

  private learn(id: AgentId, reading: DriverReading) {
    if (this.closed) return
    this.known.set(id, { ...this.known.get(id)!, ...reading })
    const patch: Record<string, unknown> = { id }
    for (const [k, v] of Object.entries(reading)) {
      if (v !== undefined) patch[k] = v
      else if (CLEARABLE.has(k as keyof DriverReading)) patch[k] = null
    }
    this.broadcast({ type: "agent.patch", ...(patch as unknown as AgentPatch) })
    if (reading.models && this.get(id).models) this.options.modelsChanged?.()
  }
}

const CLEARABLE = new Set<keyof DriverReading>(["problem", "version", "account", "usage", "usageProblem", "signInLink"])
