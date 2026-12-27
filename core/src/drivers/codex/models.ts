import { DEFAULT_MODEL, type ModelOption, type RunSettings } from "@comet/protocol"
import { MODES_WITHOUT_PLAN } from "../../engine/driver"
import type { CodexConfig, CodexModel } from "./protocol"
import type { AppServer } from "./server"

const FAST_TIER = "priority"

export class ModelCatalog {
  private models?: Promise<readonly CodexModel[]>
  constructor(private readonly server: AppServer) {}
  read(): Promise<readonly CodexModel[]> { const r = this.server.paginate<CodexModel>("model/list"); this.models = r.catch(() => ((this.models = undefined), [])); return r }
  get(): Promise<readonly CodexModel[]> { return this.models ?? this.read().catch(() => []) }
}

const defaultTier = (model: CodexModel | undefined, config: CodexConfig) => (config.service_tier === "fast" ? FAST_TIER : config.service_tier) || model?.defaultServiceTier || null

function option(m: CodexModel, config: CodexConfig): ModelOption {
  const fast = m.serviceTiers.some((t) => t.id === FAST_TIER)
  return {
    value: m.id, label: m.displayName, description: m.description, efforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort),
    defaultEffort: m.defaultReasoningEffort, fast, ...(fast && defaultTier(m, config) === FAST_TIER ? { defaultFast: true } : {}), permissionModes: MODES_WITHOUT_PLAN,
  }
}

function runsByDefault(models: readonly CodexModel[], config: CodexConfig) {
  const configured = config.model || undefined
  const model = configured ? models.find((m) => m.id === configured) : models.find((m) => m.isDefault)
  return { id: configured ?? model?.id, model }
}

export function modelOptions(models: readonly CodexModel[], config: CodexConfig = {}): ModelOption[] {
  const shown = models.filter((m) => !m.hidden).map((m) => option(m, config)), runs = runsByDefault(models, config), fallback = models.find((m) => m.isDefault)
  const byDefault = (m: CodexModel) => {
    const o = option(m, config), effort = config.model_reasoning_effort
    return { ...o, value: DEFAULT_MODEL, label: "Default", ...(effort && o.efforts.includes(effort) ? { defaultEffort: effort } : {}) }
  }
  if (runs.model) return [{ ...byDefault(runs.model), runs: runs.model.displayName }, ...shown]
  return fallback && runs.id ? [{ ...byDefault({ ...fallback, defaultServiceTier: null }), runs: runs.id, description: "The model set in Codex's config" }, ...shown] : shown
}

export interface TurnModel { readonly model?: string; readonly effort?: string; readonly serviceTier: string | null }
export function turnModel(models: readonly CodexModel[], settings: RunSettings, config: CodexConfig = {}): TurnModel {
  const byDefault = settings.model === DEFAULT_MODEL
  const { id: model, model: chosen } = byDefault ? runsByDefault(models, config) : { id: settings.model, model: models.find((m) => m.id === settings.model) }
  const effort = settings.effort ?? (byDefault ? config.model_reasoning_effort || undefined : undefined) ?? chosen?.defaultReasoningEffort
  const serviceTier = settings.fast !== undefined ? (settings.fast ? FAST_TIER : null) : defaultTier(chosen, config)
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), serviceTier }
}
export const modelName = (models: readonly CodexModel[], id: string) => models.find((m) => m.id === id)?.displayName ?? id
