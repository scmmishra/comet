import type { AccountInfo, EffortLevel, ModelInfo, Query } from "@anthropic-ai/claude-agent-sdk"
import { DEFAULT_MODEL, PERMISSION_MODES, type AgentAccount, type Effort, type ModelOption, type PermissionMode } from "@comet/protocol"

const PINNED = /^claude-/
const MODES_WITHOUT_AUTO: readonly PermissionMode[] = PERMISSION_MODES.filter((mode) => mode !== "auto")

type SettingsReader = { getSettings(): Promise<{ applied?: { effort?: Effort | null } }> }

export const sdkModel = (model: string) => (model === DEFAULT_MODEL ? undefined : model)

export const sdkEffort = (effort: Effort) => effort as EffortLevel

export async function defaultEfforts(running: Query, models: readonly ModelInfo[]): Promise<Map<string, Effort>> {
  const efforts = new Map<string, Effort>()
  for (const model of models) {
    if (!model.supportsEffort) continue
    try {
      await running.setModel(sdkModel(model.value))
      const effort = (await (running as unknown as SettingsReader).getSettings()).applied?.effort
      if (effort) efforts.set(model.value, effort)
    } catch {
    }
  }
  return efforts
}

const hasApiKey = (source: string | undefined) => !!source && source !== "none"

export function claudeAccount(account: AccountInfo = {}): AgentAccount | undefined {
  const firstParty = !account.apiProvider || account.apiProvider === "firstParty"
  if (firstParty && account.tokenSource === "none" && !hasApiKey(account.apiKeySource) && !account.email && !account.subscriptionType) return undefined
  const method = account.email ? undefined : hasApiKey(account.apiKeySource) ? `an API key from ${account.apiKeySource}` : firstParty ? undefined : account.apiProvider
  return {
    ...(account.email ? { email: account.email } : {}),
    ...(account.organization ? { organization: account.organization } : {}),
    ...(account.subscriptionType ? { plan: account.subscriptionType } : {}),
    ...(method ? { method } : {}),
  }
}

export function modelOptions(models: readonly ModelInfo[], defaultEfforts: ReadonlyMap<string, Effort> = new Map()): ModelOption[] {
  return models.map((model) => {
    const defaultEffort = defaultEfforts.get(model.value)
    const runs = model.resolvedModel ? modelLabel(model.resolvedModel) : undefined
    return {
      value: model.value,
      label: model.displayName,
      description: model.description,
      ...(runs && !runs.toLowerCase().startsWith(model.displayName.toLowerCase()) ? { runs } : {}),
      efforts: model.supportsEffort ? (model.supportedEffortLevels ?? []) : [],
      ...(defaultEffort ? { defaultEffort } : {}),
      fast: !!model.supportsFastMode,
      permissionModes: model.supportsAutoMode ? PERMISSION_MODES : MODES_WITHOUT_AUTO,
      ...(PINNED.test(model.value) ? { older: true } : {}),
    }
  })
}

export function modelLabel(id: string): string {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d))?(?:-|$)/.exec(id)
  if (!match) return id
  const [, family, major, minor] = match
  return `${family![0]!.toUpperCase()}${family!.slice(1)} ${major}${minor ? `.${minor}` : ""}`
}
