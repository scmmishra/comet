import { AGENTS, type AgentId, type AgentInfo, type AgentPatch, type CoreMessage, type Skill } from "@comet/protocol"
import { version as coreVersion } from "../../package.json"
import { errorMessage } from "../platform/errors"
import { CommandLists } from "./command-lists"
import { NULL_PRESENTER, type Driver, type DriverHost, type DriverReading, type CometToolPresenter } from "./driver"
import { SessionRunner } from "./session"
import type { LoopStore } from "./store"

type Send = (message: CoreMessage) => void

type AgentAction = "update" | "install" | "signIn"

const ACTIONS: Record<AgentAction, { readonly name: string; readonly state: AgentInfo["state"]; readonly stoppable: boolean; readonly run: (agent: Driver, signal: AbortSignal) => Promise<void> | undefined }> = {
  update: { name: "updater", state: "updating", stoppable: false, run: (agent) => agent.update?.() },
  install: { name: "installer", state: "installing", stoppable: true, run: (agent, signal) => agent.install?.(signal) },
  signIn: { name: "sign-in", state: "signing-in", stoppable: true, run: (agent, signal) => agent.signIn?.(signal) },
}

export type AgentSettings = Omit<DriverHost, "publish" | "coreVersion" | "presenter" | "mirror">

export interface AgentsOptions {
  readonly store: LoopStore
  readonly presenter?: CometToolPresenter
}

export class Agents {
  readonly store: LoopStore
  private readonly agents: ReadonlyMap<AgentId, Driver>
  private readonly known: Map<AgentId, AgentInfo>
  private readonly running = new Map<AgentId, { readonly action: AgentAction; readonly abort: AbortController }>()
  private inspected = false
  private readonly commandLists = new CommandLists()

  constructor(
    private readonly broadcast: Send,
    settings: AgentSettings,
    makers: Partial<Record<AgentId, (host: DriverHost) => Driver>> = {},
    options: AgentsOptions,
  ) {
    this.store = options.store
    const made = AGENTS.flatMap((id): Driver[] => {
      const make = makers[id]
      if (!make) return []
      const driver = make({
        ...settings,
        coreVersion,
        presenter: options.presenter ?? NULL_PRESENTER,
        mirror: this.store,
        publish: (reading) => this.learn(id, reading),
      })
      return [
        {
          ...driver,
          open: (dir, emit, sessionOptions) =>
            new SessionRunner(
              (e, o) => driver.open(dir, e, o),
              emit,
              sessionOptions,
              this.store.recorder(id, dir, sessionOptions),
            ),
        },
      ]
    })
    this.agents = new Map(made.map((agent) => [agent.id, agent]))
    this.known = new Map(made.map((agent) => [agent.id, { id: agent.id, name: agent.name, state: "checking", models: [], features: agent.features }]))
  }

  get(id: AgentId): Driver {
    const agent = this.agents.get(id)
    if (!agent) throw new Error(`Comet does not run an agent called ${id}.`)
    return agent
  }

  all(): readonly Driver[] {
    return [...this.agents.values()]
  }

  info(id: AgentId): AgentInfo | undefined {
    return this.known.get(id)
  }

  send(reply: Send) {
    reply(this.message())
    if (this.inspected) return
    this.inspected = true
    for (const agent of this.agents.values()) void this.inspect(agent)
  }

  async commands(dir: string): Promise<Partial<Record<AgentId, Skill[] | null>>> {
    return Object.fromEntries(await Promise.all(this.all().map(async (agent) => [agent.id, await this.commandLists.of(agent, dir)] as const)))
  }

  forgetCommands() {
    this.commandLists.forget()
  }

  refreshUsage() {
    for (const agent of this.agents.values()) void agent.refreshUsage().catch(() => undefined)
  }

  async run(id: AgentId, action: AgentAction) {
    const agent = this.get(id)
    const { name, state, run } = ACTIONS[action]
    if (!agent[action]) throw new Error(`${agent.name} has no ${name} Comet can run.`)
    if (this.running.has(id)) return
    const abort = new AbortController()
    this.running.set(id, { action, abort })
    this.learn(id, { state, problem: undefined })
    try {
      await run(agent, abort.signal)
    } catch (error) {
      if (!abort.signal.aborted) throw error
    } finally {
      this.running.delete(id)
      if (this.known.get(id)?.signInLink) this.learn(id, { signInLink: undefined })
      await this.inspect(agent)
    }
  }

  cancel(id: AgentId) {
    const running = this.running.get(id)
    if (running && ACTIONS[running.action].stoppable) running.abort.abort()
  }

  close() {
    for (const agent of this.agents.values()) agent.close()
  }

  private async inspect(agent: Driver) {
    await agent.inspect().catch((error) => this.learn(agent.id, { state: "signed-out", problem: errorMessage(error) }))
  }

  private learn(id: AgentId, reading: DriverReading) {
    this.known.set(id, { ...this.known.get(id)!, ...reading })
    this.broadcast({ type: "agent.patch", ...toAgentPatch(id, reading) })
  }

  private message(): CoreMessage {
    return { type: "agents", agents: [...this.known.values()] }
  }
}

const CLEARABLE: ReadonlySet<keyof DriverReading> = new Set(["problem", "version", "account", "usage", "usageProblem", "signInLink"])

function toAgentPatch(id: AgentId, reading: DriverReading): AgentPatch {
  const patch: Record<string, unknown> = { id }
  for (const [key, value] of Object.entries(reading)) {
    if (value !== undefined) patch[key] = value
    else if (CLEARABLE.has(key as keyof DriverReading)) patch[key] = null
  }
  return patch as unknown as AgentPatch
}
