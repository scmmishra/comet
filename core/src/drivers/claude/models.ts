import type { AccountInfo, EffortLevel, ModelInfo, Query } from "@anthropic-ai/claude-agent-sdk"
import { DEFAULT_MODEL, PERMISSION_MODES, type AgentAccount, type Effort, type ModelOption } from "@comet/protocol"

const MODES_WITHOUT_AUTO = PERMISSION_MODES.filter((mode) => mode !== "auto")
type SettingsReader = { getSettings(): Promise<{ applied?: { effort?: Effort | null } }> }
export const sdkModel = (model: string) => (model === DEFAULT_MODEL ? undefined : model)
export const sdkEffort = (effort: Effort) => effort as EffortLevel

export async function defaultEfforts(running: Query, models: readonly ModelInfo[]): Promise<Map<string, Effort>> {
  const efforts = new Map<string, Effort>()
  for (const model of models) {
    if (!model.supportsEffort) continue
    try { await running.setModel(sdkModel(model.value)); const effort = (await (running as unknown as SettingsReader).getSettings()).applied?.effort; if (effort) efforts.set(model.value, effort) } catch {}
  }
  return efforts
}

export function claudeAccount(a: AccountInfo = {}): AgentAccount | undefined {
  const firstParty = !a.apiProvider || a.apiProvider === "firstParty", hasKey = !!a.apiKeySource && a.apiKeySource !== "none"
  if (firstParty && a.tokenSource === "none" && !hasKey && !a.email && !a.subscriptionType) return undefined
  const method = a.email ? undefined : hasKey ? `an API key from ${a.apiKeySource}` : firstParty ? undefined : a.apiProvider
  return { ...(a.email ? { email: a.email } : {}), ...(a.organization ? { organization: a.organization } : {}), ...(a.subscriptionType ? { plan: a.subscriptionType } : {}), ...(method ? { method } : {}) }
}

export const modelOptions = (models: readonly ModelInfo[], efforts: ReadonlyMap<string, Effort> = new Map()): ModelOption[] =>
  models.map((m) => {
    const defaultEffort = efforts.get(m.value), runs = m.resolvedModel ? modelLabel(m.resolvedModel) : undefined
    return {
      value: m.value, label: m.displayName, description: m.description,
      ...(runs && !runs.toLowerCase().startsWith(m.displayName.toLowerCase()) ? { runs } : {}),
      efforts: m.supportsEffort ? (m.supportedEffortLevels ?? []) : [], ...(defaultEffort ? { defaultEffort } : {}),
      fast: !!m.supportsFastMode, permissionModes: m.supportsAutoMode ? PERMISSION_MODES : MODES_WITHOUT_AUTO, ...(/^claude-/.test(m.value) ? { older: true } : {}),
    }
  })

export const modelLabel = (id: string) => {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d))?(?=$|[-@[])/.exec(id)
  return m ? `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}` : id
}
