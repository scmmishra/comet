import { DEFAULT_MODEL, type Effort, type ModelOption } from "@comet/protocol"
import { existsSync, readFileSync } from "node:fs"
import { writeJsonFile } from "../../platform/data-files"
import { choices, modelOption, thoughtOption } from "./config-options"
import type { ConfigOption, SelectChoice } from "./protocol"
import { offeredModes } from "./modes"

/**
 * The models a session last reported, the one it ran by default, the thinking levels of each model seen
 * selected, and the modes a session last listed, by the agent's ids.
 */
interface CachedModels {
  readonly current?: string
  readonly models: readonly SelectChoice[]
  readonly efforts: Readonly<Record<string, readonly Effort[]>>
  readonly defaultEfforts?: Readonly<Record<string, Effort>>
  readonly modes?: readonly string[]
}

/**
 * The models and modes Antigravity offers the account, kept in a file so the picker has them before a
 * session runs. The agent lists a model's thinking levels only while that model is selected, so the cache
 * learns each model's levels as the sign-in and sessions select it.
 */
export class ModelCache {
  private cached?: { readonly path: string; readonly data: CachedModels }

  constructor(private readonly path: () => string) {}

  /**
   * Takes what a session reported, and answers the models as Comet lists them. Settings without a model
   * change nothing. Only `opened` settings say which model the account runs by default.
   */
  learn(options: readonly ConfigOption[], opened: boolean): ModelOption[] {
    const model = modelOption(options)
    if (!model || typeof model.currentValue !== "string") return this.options()
    const thought = thoughtOption(options)
    const cached = this.read()
    const efforts = { ...cached.efforts, [model.currentValue]: thought ? choices(thought).map((choice) => choice.value) : [] }
    const defaultEfforts = { ...(cached.defaultEfforts ?? {}) }
    if (thought && typeof thought.currentValue === "string" && (opened || !(model.currentValue in defaultEfforts))) {
      defaultEfforts[model.currentValue] = thought.currentValue
    }
    const current = opened ? model.currentValue : cached.current
    this.write({ ...cached, ...(current ? { current } : {}), models: choices(model), efforts, defaultEfforts })
    return this.options()
  }

  /** Takes the modes a session listed, by the agent's ids, and answers the models as Comet lists them. */
  learnModes(modes: readonly string[]): ModelOption[] {
    this.write({ ...this.read(), modes })
    return this.options()
  }

  /** The modes a session last listed, by the agent's ids. Undefined before any did. */
  modes(): readonly string[] | undefined {
    return this.read().modes
  }

  /** The models as Comet lists them, with Antigravity's default first. */
  options(): ModelOption[] {
    return modelOptions(this.read())
  }

  private read(): CachedModels {
    const file = this.path()
    if (this.cached?.path === file) return this.cached.data
    let data: CachedModels = { models: [], efforts: {} }
    try {
      if (existsSync(file)) data = JSON.parse(readFileSync(file, "utf8")) as CachedModels
    } catch {
      // Ignore corrupt cache files and fall back to an empty catalog.
    }
    this.cached = { path: file, data }
    return data
  }

  private write(data: CachedModels) {
    const file = this.path()
    this.cached = { path: file, data }
    writeJsonFile(file, data)
  }
}

/** The cached models as Comet lists them. "Default" names the model the account runs by default. */
function modelOptions({ current, models, efforts, defaultEfforts, modes }: CachedModels): ModelOption[] {
  const permissionModes = offeredModes(modes)
  const option = (value: string, label: string, description: string, effortSource = value): ModelOption => {
    const defaultEffort = defaultEfforts?.[effortSource]
    return {
      value,
      label,
      description,
      efforts: efforts[effortSource] ?? [],
      ...(defaultEffort ? { defaultEffort } : {}),
      fast: false,
      permissionModes,
    }
  }
  const runs = models.find((model) => model.value === current)?.name
  return [
    { ...option(DEFAULT_MODEL, "Default", "", current), ...(runs ? { runs } : {}) },
    ...distinct(models).map((model) => option(model.value, model.label, model.description ?? "")),
  ]
}

/**
 * Each model once, by id. Antigravity can list two ids under one name, so a name that repeats an earlier
 * one also gives the id, as T3 Code labels it.
 */
function distinct(models: readonly SelectChoice[]) {
  const ids = new Set<string>()
  const names = new Set<string>()
  return models.flatMap((model) => {
    if (ids.has(model.value)) return []
    ids.add(model.value)
    const label = names.has(model.name) ? `${model.name} (${model.value})` : model.name
    names.add(model.name)
    return [{ ...model, label }]
  })
}
