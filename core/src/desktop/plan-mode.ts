import type { CoreMessage, ModelOption, RunSettings, TabInfo } from "@comet/protocol"

// A client from before plan mode cannot read a message that names it. It shows Supervised instead, the closest mode it knows.
const lowered = <T extends Pick<RunSettings, "permissionMode">>(held: T): T => (held.permissionMode === "plan" ? { ...held, permissionMode: "default" } : held)
const offered = (models: readonly ModelOption[]) => models.map((m) => ({ ...m, permissionModes: m.permissionModes.filter((mode) => mode !== "plan") }))
const each = <T, U>(record: Readonly<Record<string, T>>, change: (value: T) => U) => Object.fromEntries(Object.entries(record).map(([key, value]) => [key, change(value)]))

export function withoutPlanMode(message: CoreMessage): CoreMessage {
  switch (message.type) {
    case "settings": return { ...message, settings: { ...message.settings, agents: each(message.settings.agents, lowered) as typeof message.settings.agents } }
    case "tabs": return { ...message, tabs: message.tabs.map(lowered) }
    case "tab.reopened": return { ...message, tab: lowered(message.tab) }
    case "tab.mode": return lowered(message)
    case "agents": return { ...message, agents: message.agents.map((agent) => ({ ...agent, models: offered(agent.models) })) }
    case "agent.patch": return message.models ? { ...message, models: offered(message.models) } : message
    case "project": return message.part === "models" ? { ...message, value: each(message.value, (models) => models && offered(models)) } : message
    default: return message
  }
}

/** The mode of a tab such a client saved. The Supervised it was shown for plan mode is no choice of the user's. */
export const savedMode = (tab: TabInfo, known: TabInfo | undefined) =>
  known?.permissionMode === "plan" && known.agent === tab.agent && tab.permissionMode === "default" ? known.permissionMode : tab.permissionMode
