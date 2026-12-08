import { DEFAULT_MODEL, PERMISSION_MODES, type ModelOption, type RunSettings } from "@comet/protocol"
import type { CodexConfig, CodexModel } from "./protocol"
import type { AppServer } from "./server"

/** The service tier Codex calls Fast. */
const FAST_TIER = "priority"
/** What Codex's config may call the Fast tier, as T3 Code reads it. */
const FAST_ALIAS = "fast"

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

/** The models as Comet lists them: Codex's default first, then each model Codex shows in its own picker. */
export function modelOptions(models: readonly CodexModel[]): ModelOption[] {
  const fallback = models.find((model) => model.isDefault)
  const shown = models.filter((model) => !model.hidden).map((model) => option(model))
  if (!fallback) return shown
  return [{ ...option(fallback), value: DEFAULT_MODEL, label: "Default", runs: fallback.displayName }, ...shown]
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
 * names the model and effort in Codex's config for the project, else the model Codex marks as its default,
 * which is the one Comet shows Default runs. An effort the tab leaves unset is the model's default effort.
 * A tab that leaves Fast unset runs at the tier in Codex's config, after T3 Code, else at the model's default tier.
 */
export function turnModel(models: readonly CodexModel[], settings: RunSettings, config: CodexConfig = {}): TurnModel {
  const byDefault = settings.model === DEFAULT_MODEL
  const configured = byDefault ? config.model || undefined : undefined
  const chosen = configured ? models.find((model) => model.id === configured) : byDefault ? models.find((model) => model.isDefault) : models.find((model) => model.id === settings.model)
  const model = chosen?.id ?? configured ?? (byDefault ? undefined : settings.model)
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
