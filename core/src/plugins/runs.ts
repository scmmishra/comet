import { AGENTS, type AgentId, type RunSettings, type TabInfo } from "@comet/protocol"
import { requireFeature } from "../engine/driver"
import { isBeingRemoved } from "../engine/git/worktrees"
import { cannotOpen } from "../engine/project/project-path"
import type { Agents } from "../engine/registry"
import { notReady, resolveRunAgent, startRun } from "../engine/run"
import { isRecord } from "../platform/text"

export interface RunOptions { readonly agent?: unknown; readonly model?: unknown; readonly effort?: unknown; readonly schema?: unknown }
/** `dir` is the folder it works in, which the tab may leave. */
export interface PluginRun { readonly dir: string; readonly done: Promise<unknown>; stop(): void; close(): void }

export function runForPlugin(agents: Pick<Agents, "get" | "info">, tab: TabInfo, prompt: string, options: RunOptions = {}): PluginRun {
  if (!prompt.trim()) throw new Error("A plugin's run needs a prompt. It cannot be empty.")
  if (isBeingRemoved(tab.project)) throw cannotOpen(tab.project)
  const { agent: named, model: asked, effort: askedEffort, schema } = options
  if (named !== undefined && !AGENTS.includes(named as AgentId)) throw new Error(`Comet runs no agent called "${String(named)}". Its agents are: ${AGENTS.join(", ")}.`)
  if (asked !== undefined && named === undefined) throw new Error("A run names a model only with its agent, since each agent names its models its own way.")
  if (schema !== undefined && !isRecord(schema)) throw new Error("A run's schema must be a JSON schema object.")

  const ownAgent = named === undefined, id = (named as AgentId | undefined) ?? tab.agent, info = agents.info(id)
  if (!info) throw new Error(`Comet runs no agent called "${id}".`)
  const blocked = notReady(info)
  if (blocked) throw new Error(`${blocked} Set it up in Settings, under Agents.`)
  const agent = agents.get(id)
  if (schema !== undefined) requireFeature(agent, "structured-output", "give a reply that follows a JSON schema")

  const picked = !ownAgent || askedEffort !== undefined ? resolveRunAgent(agents, id, ownAgent ? tab.model : asked, askedEffort) : undefined
  const model = ownAgent ? tab.model : picked!.model.value, effort = askedEffort !== undefined ? picked!.effort : ownAgent ? tab.effort : undefined
  const settings: RunSettings = { agent: id, model, ...(effort ? { effort } : {}), ...(ownAgent && tab.fast !== undefined ? { fast: tab.fast } : {}), permissionMode: "default" }
  const run = startRun(agent, tab.project, { settings, ...(schema ? { outputSchema: schema } : {}) }, prompt, {
    request: (item, s) => { if (!item.answered) item.type === "permission" ? s.answerPermission(item.requestId, "decline") : s.answerQuestion(item.requestId, undefined) },
  })
  return {
    dir: tab.project, stop: run.stop, close: run.close,
    done: run.done.then((o) => {
      if (o.status === "stopped") throw new Error("The run was stopped before it finished.")
      if (o.status === "failed") throw new Error(o.error ? `The run failed: ${o.error}` : "The run ended without an answer.")
      if (schema !== undefined && o.output === undefined) throw new Error("The agent's reply did not follow the run's schema.")
      return schema === undefined ? o.answer : o.output
    }),
  }
}
