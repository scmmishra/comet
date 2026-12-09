import { DEFAULT_MODEL, PERMISSION_MODES, type ModelOption, type RunSettings } from "@comet/protocol"
import type { CodexConfig, CodexModel } from "./protocol"
import type { AppServer } from "./server"

/** The service tier Codex calls Fast. */
const FAST_TIER = "priority"
/** What Codex's config may call the Fast tier, as T3 Code reads it. */
const FAST_ALIAS = "fast"
/** How Settings describes a model Default runs from Codex's config that the catalog does not list. */
const CONFIGURED_MODEL = "The model set in Codex's config"

/**
 * The models Codex offers the account, read once and kept. A turn names its model and effort from
 * them, and Settings lists them.
 */
export class ModelCatalog {
  private models?: Promise<readonly CodexModel[]>

  constructor(private readonly server: AppServer) {}

  /** Reads the models again, page by page. */
  read(): Promise<readonly CodexModel[]> {
    const reading = listModels(this.server)
    this.models = reading.catch(() => {
      this.models = undefined
      return []
    })
    return reading
  }

  /** The models last read, read now if they never were. A failed read gives none, and the next ask reads again. */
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

/**
 * The models as Comet lists them: Default first, then each model Codex shows in its own picker. Default
 * describes the model it runs, from Codex's config. A model the catalog does not list takes the catalog
 * default's efforts and speed, since Comet knows none of its own.
 */
export function modelOptions(models: readonly CodexModel[], config: CodexConfig = {}): ModelOption[] {
  const shown = models.filter((model) => !model.hidden).map((model) => option(model))
  const runs = runsByDefault(models, config)
  const fallback = models.find((model) => model.isDefault)
  if (runs.model) return [{ ...option(runs.model), value: DEFAULT_MODEL, label: "Default", runs: runs.model.displayName }, ...shown]
  if (!fallback || !runs.id) return shown
  return [{ ...option(fallback), value: DEFAULT_MODEL, label: "Default", runs: runs.id, description: CONFIGURED_MODEL }, ...shown]
}

/**
 * The model Default runs: the one Codex's config names, else the one Codex marks as its default. `model` is
 * missing when the config names a model the catalog does not list.
 */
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

/** The model, effort and speed a turn runs with, as `turn/start` takes them. */
export interface TurnModel {
  readonly model?: string
  readonly effort?: string
  /** Null runs at standard speed. */
  readonly serviceTier: string | null
}

/**
 * What a turn runs with. Codex keeps a turn's model, effort and tier for the turns after it, so each
 * turn names all three. Otherwise a tab set back to Default would keep the model it had before. Default
 * names the model and effort in Codex's config for the project, else the model Codex marks as its default.
 * Settings shows the model the user's config names, so a project's config may run another. An effort the
 * tab leaves unset is the model's default effort.
 * A tab that leaves Fast unset runs at the tier in Codex's config, after T3 Code, else at the model's default tier.
 */
export function turnModel(models: readonly CodexModel[], settings: RunSettings, config: CodexConfig = {}): TurnModel {
  const byDefault = settings.model === DEFAULT_MODEL
  const { id: model, model: chosen } = byDefault ? runsByDefault(models, config) : { id: settings.model, model: models.find((found) => found.id === settings.model) }
  const effort = settings.effort ?? (byDefault ? config.model_reasoning_effort || undefined : undefined) ?? chosen?.defaultReasoningEffort
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), serviceTier: serviceTier(settings.fast, config.service_tier, chosen?.defaultServiceTier) }
}

/** The tier a turn runs at: the tab's Fast when it is set, else the config's, else the model's. Null runs at standard speed. */
function serviceTier(fast: boolean | undefined, configured: string | null | undefined, modelDefault: string | null | undefined): string | null {
  if (fast !== undefined) return fast ? FAST_TIER : null
  if (configured) return configured === FAST_ALIAS ? FAST_TIER : configured
  return modelDefault || null
}

/** A model's name as Comet shows it, such as "GPT-6-Sol". An unknown id passes through. */
export const modelName = (models: readonly CodexModel[], id: string) => models.find((model) => model.id === id)?.displayName ?? id
