import { AGENTS, type AgentId, type RunSettings, type TabInfo } from "@comet/protocol"
import { requireFeature } from "../engine/driver"
import type { Agents } from "../engine/registry"
import { chosenEffort, chosenModel, notReady, startTask, type TaskOutcome } from "../engine/tasks"

export interface RunOptions {
  readonly agent?: unknown
  readonly model?: unknown
  readonly effort?: unknown
  readonly schema?: unknown
}

export interface PluginRun {
  readonly done: Promise<unknown>
  stop(): void
  close(): void
}

export function runForPlugin(agents: Pick<Agents, "get" | "info">, tab: TabInfo, prompt: string, options: RunOptions = {}): PluginRun {
  if (!prompt.trim()) throw new Error("A plugin's run needs a prompt. It cannot be empty.")
  const { agent: named, model: asked, effort: askedEffort, schema } = options
  if (named !== undefined && !AGENTS.includes(named as AgentId)) throw new Error(`Comet runs no agent called "${String(named)}". Its agents are: ${AGENTS.join(", ")}.`)
  if (asked !== undefined && named === undefined) throw new Error("A run names a model only with its agent, since each agent names its models its own way.")
  if (schema !== undefined && (typeof schema !== "object" || schema === null || Array.isArray(schema))) throw new Error("A run's schema must be a JSON schema object.")

  const id = (named as AgentId | undefined) ?? tab.agent
  const info = agents.info(id)
  if (!info) throw new Error(`Comet runs no agent called "${id}".`)
  const reason = notReady(info)
  if (reason) throw new Error(`${reason} Set it up in Settings, under Providers.`)
  const agent = agents.get(id)
  if (schema !== undefined) requireFeature(agent, "structured-output", "give a reply that follows a JSON schema")

  const ownAgent = named === undefined
  const model = ownAgent ? tab.model : chosenModel(info, asked).value
  const effort = askedEffort !== undefined ? chosenEffort(info, chosenModel(info, model), askedEffort) : ownAgent ? tab.effort : undefined
  const settings: RunSettings = { agent: id, model, ...(effort ? { effort } : {}), ...(ownAgent && tab.fast ? { fast: true } : {}), permissionMode: "default" }

  const task = startTask(agent, tab.project, { settings, ...(schema ? { outputSchema: schema as Record<string, unknown> } : {}) }, prompt, {
    request: (item, session) => {
      if (item.answered) return
      if (item.type === "permission") session.answerPermission(item.requestId, "decline")
      else session.answerQuestion(item.requestId, undefined)
    },
  })
  return { done: task.done.then((outcome) => replyOf(outcome, schema !== undefined)), stop: task.stop, close: task.close }
}

function replyOf(outcome: TaskOutcome, structured: boolean): unknown {
  if (outcome.status === "stopped") throw new Error("The run was stopped before it finished.")
  if (outcome.status === "failed") throw new Error(outcome.error ? `The run failed: ${outcome.error}` : "The run ended without an answer.")
  if (!structured) return outcome.answer
  if (outcome.output === undefined) throw new Error("The agent's reply did not follow the run's schema.")
  return outcome.output
}
