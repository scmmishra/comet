import { DEFAULT_MODEL, type AgentInfo, type ModelOption, type ThreadEvent, type ThreadItem } from "@comet/protocol"
import type { Driver, DriverSession, DriverSessionConfig } from "./driver"

export type TaskRequest = Extract<ThreadItem, { readonly type: "permission" | "question" }>

export interface TaskWatch {
  readonly item?: (item: ThreadItem) => void
  readonly removeItems?: (ids: readonly string[]) => void
  readonly request: (item: TaskRequest, session: DriverSession) => void
}

export type TaskOutcome =
  | { readonly status: "completed"; readonly answer: string; readonly stopReasons: readonly string[]; readonly output?: unknown }
  | { readonly status: "failed"; readonly error?: string; readonly lastAnswer?: string }
  | { readonly status: "stopped"; readonly lastAnswer?: string }

export interface Task {
  readonly session: DriverSession
  readonly done: Promise<TaskOutcome>
  stop(): void
  close(): void
}

export function startTask(agent: Pick<Driver, "open">, dir: string, run: Pick<DriverSessionConfig, "settings" | "outputSchema">, prompt: string, watch: TaskWatch): Task {
  const items = new Map<string, ThreadItem>()
  const runningSubagents = new Set<string>()
  let failed = false
  let stopping = false
  let ended = false
  let resolve!: (outcome: TaskOutcome) => void
  const done = new Promise<TaskOutcome>((settle) => (resolve = settle))

  const finish = (stopped = false) => {
    if (ended) return
    ended = true
    session.close()
    resolve(outcomeOf([...items.values()], stopped))
  }
  const turnEnded = () => {
    if (stopping || failed) return finish(stopping)
    if (runningSubagents.size) return
    const owed = session.owedTurn?.()
    if (!owed) return finish()
    void owed.then(() => session.busy || finish())
  }
  const emit = (event: ThreadEvent) => {
    if (ended) return
    if (event.kind === "status") {
      if (event.busy) failed = false
      if (!event.busy) turnEnded()
      return
    }
    if (event.kind === "subagent" || event.kind === "subagent.meta") {
      if (event.subagent.status === "running") {
        runningSubagents.add(event.subagent.id)
      } else {
        runningSubagents.delete(event.subagent.id)
        if (!runningSubagents.size && !session.busy) turnEnded()
      }
      return
    }
    if (event.kind === "items.remove") {
      event.ids.forEach((id) => items.delete(id))
      watch.removeItems?.(event.ids)
      return
    }
    if (event.kind === "text.delta") {
      const current = items.get(event.id)
      if (current?.type !== "text") return
      const next: ThreadItem = { ...current, text: current.text + event.delta }
      items.set(next.id, next)
      watch.item?.(next)
      return
    }
    if (event.kind === "thought.delta") {
      const current = items.get(event.id)
      if (current?.type !== "thinking") return
      const next: ThreadItem = { ...current, text: current.text + event.delta, ...(event.label !== undefined ? { label: event.label } : {}) }
      items.set(next.id, next)
      watch.item?.(next)
      return
    }
    if (event.kind !== "item") return
    if (event.item.type === "permission" || event.item.type === "question") return watch.request(event.item, session)
    if (event.item.type === "user") return
    items.set(event.item.id, event.item)
    watch.item?.(event.item)
    if (event.item.type !== "error") return
    failed = true
    if (!session.busy) finish()
  }
  const session = agent.open(dir, emit, { ...run, onSessionId: () => {}, ephemeral: true })
  session.send(prompt)
  return {
    session,
    done,
    stop: () => {
      if (ended) return
      if (!session.busy) return finish(true)
      stopping = true
      void session.interrupt().catch(() => undefined)
    },
    close: () => finish(true),
  }
}

export function notReady(info: AgentInfo): string | undefined {
  return info.state === "ready" ? undefined : `${info.name} is not ready: ${(info.problem ?? info.state).replace(/\.$/, "")}.`
}

export function chosenModel(info: AgentInfo, asked: unknown): ModelOption {
  const wanted = typeof asked === "string" && asked.trim() ? asked.trim().toLowerCase() : DEFAULT_MODEL
  const model = info.models.find((found) => [found.value, found.label, found.runs].some((name) => name?.toLowerCase() === wanted))
  if (!model) throw new Error(`${info.name} has no model called "${String(asked)}". Its models are: ${info.models.map((found) => found.value).join(", ")}.`)
  return model
}

export function chosenEffort(info: AgentInfo, model: ModelOption, asked: unknown): string | undefined {
  if (typeof asked !== "string" || !asked.trim()) return undefined
  const effort = asked.trim().toLowerCase()
  if (!model.efforts.includes(effort)) throw new Error(`${info.name}'s ${model.label} has no effort level "${asked}". ${model.efforts.length ? `Its levels are: ${model.efforts.join(", ")}.` : "It takes none."}`)
  return effort
}

function outcomeOf(items: readonly ThreadItem[], stopped: boolean): TaskOutcome {
  const answerAt = (among: readonly ThreadItem[]) => among.findLastIndex((item) => item.type === "text" && item.text.trim())
  const lastAnswer = (among: readonly ThreadItem[]) => {
    const answer = among[answerAt(among)]
    return answer?.type === "text" ? { lastAnswer: answer.text } : {}
  }
  const errorAt = items.findLastIndex((item) => item.type === "error")
  const error = items[errorAt]
  if (error?.type === "error") return { status: "failed", error: error.message, ...lastAnswer(items.slice(0, errorAt)) }
  const result = items.findLast((item) => item.type === "result")
  if (stopped || (result?.type === "result" && result.stopped)) return { status: "stopped", ...lastAnswer(items) }
  const output = result?.type === "result" && result.output !== undefined ? { output: result.output } : undefined
  const answeredAt = answerAt(items)
  const answer = items[answeredAt]
  if (answer?.type !== "text" && !output) return { status: "failed" }
  const stopReasons = items.slice(answeredAt + 1).flatMap((item) => (item.type === "notice" && item.stopsTurn ? [item.text] : []))
  return { status: "completed", answer: answer?.type === "text" ? answer.text : "", stopReasons, ...output }
}
