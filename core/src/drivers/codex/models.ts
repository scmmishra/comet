import { DEFAULT_MODEL, PERMISSION_MODES, type ModelOption, type RunSettings } from "@comet/protocol"
import type { CodexConfig, CodexModel } from "./protocol"
import type { AppServer } from "./server"

const FAST_TIER = "priority"
const FAST_ALIAS = "fast"
const CONFIGURED_MODEL = "The model set in Codex's config"

export class ModelCatalog {
  private models?: Promise<readonly CodexModel[]>

  constructor(private readonly server: AppServer) {}

  read(): Promise<readonly CodexModel[]> {
    const reading = listModels(this.server)
    this.models = reading.catch(() => {
      this.models = undefined
      return []
    })
    return reading
  }

  get(): Promise<readonly CodexModel[]> {
    return this.models ?? this.read().catch(() => [])
  }
}

async function listModels(server: AppServer): Promise<CodexModel[]> {
  const models: CodexModel[] = []
  let cursor: string | null = null
  do {
    const page: { data: CodexModel[]; nextCursor: string | null } = await server.request("model/list", cursor ? { cursor } : {})
    models.push(...page.data)
    cursor = page.nextCursor
  } while (cursor)
  return models
}

export function modelOptions(models: readonly CodexModel[], config: CodexConfig = {}): ModelOption[] {
  const shown = models.filter((model) => !model.hidden).map((model) => option(model))
  const runs = runsByDefault(models, config)
  const fallback = models.find((model) => model.isDefault)
  if (runs.model) return [{ ...option(runs.model), value: DEFAULT_MODEL, label: "Default", runs: runs.model.displayName }, ...shown]
  if (!fallback || !runs.id) return shown
  return [{ ...option(fallback), value: DEFAULT_MODEL, label: "Default", runs: runs.id, description: CONFIGURED_MODEL }, ...shown]
}

function runsByDefault(models: readonly CodexModel[], config: CodexConfig): { readonly id?: string; readonly model?: CodexModel } {
  const configured = config.model || undefined
  const model = configured ? models.find((found) => found.id === configured) : models.find((found) => found.isDefault)
  return { id: configured ?? model?.id, model }
}

function option(model: CodexModel): ModelOption {
  return {
    value: model.id,
    label: model.displayName,
    description: model.description,
    efforts: model.supportedReasoningEfforts.map((effort) => effort.reasoningEffort),
    defaultEffort: model.defaultReasoningEffort,
    fast: model.serviceTiers.some((tier) => tier.id === FAST_TIER),
    permissionModes: PERMISSION_MODES,
  }
}

export interface TurnModel {
  readonly model?: string
  readonly effort?: string
  readonly serviceTier: string | null
}

export function turnModel(models: readonly CodexModel[], settings: RunSettings, config: CodexConfig = {}): TurnModel {
  const byDefault = settings.model === DEFAULT_MODEL
  const { id: model, model: chosen } = byDefault ? runsByDefault(models, config) : { id: settings.model, model: models.find((found) => found.id === settings.model) }
  const effort = settings.effort ?? (byDefault ? config.model_reasoning_effort || undefined : undefined) ?? chosen?.defaultReasoningEffort
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), serviceTier: serviceTier(settings.fast, config.service_tier, chosen?.defaultServiceTier) }
}

function serviceTier(fast: boolean | undefined, configured: string | null | undefined, modelDefault: string | null | undefined): string | null {
  if (fast !== undefined) return fast ? FAST_TIER : null
  if (configured) return configured === FAST_ALIAS ? FAST_TIER : configured
  return modelDefault || null
}

export const modelName = (models: readonly CodexModel[], id: string) => models.find((model) => model.id === id)?.displayName ?? id
