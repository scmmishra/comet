import { DEFAULT_MODEL, type Effort, type ModelOption, type PermissionMode } from "@comet/protocol"
import { existsSync, readFileSync } from "node:fs"
import { parseJson, writeJsonFile } from "../../platform/data-files"
import type { ConfigOption, SelectChoice } from "./protocol"

// agy has no mode that never asks, and refuses `yolo`.
const MODES: Partial<Record<PermissionMode, string>> = { default: "default", acceptEdits: "accept-edits", auto: "auto" }
export interface ResolvedMode { readonly mode: PermissionMode; readonly id: string; readonly fellBack: boolean }
export const offeredModes = (listed: readonly string[] | undefined): PermissionMode[] => {
  const modes = Object.keys(MODES) as PermissionMode[]
  return listed ? modes.filter((m) => m === "default" || listed.includes(MODES[m]!)) : modes
}
export const resolvedMode = (mode: PermissionMode, listed: readonly string[] | undefined): ResolvedMode =>
  offeredModes(listed).includes(mode) ? { mode, id: MODES[mode]!, fellBack: false } : { mode: "default", id: MODES.default!, fellBack: mode !== "default" }
export const modeId = (mode: PermissionMode, listed: readonly string[] | undefined) => resolvedMode(mode, listed).id

export const modelOption = (options: readonly ConfigOption[]) => options.find((o) => o.type === "select" && (o.id === "model" || o.category === "model"))
export const thoughtOption = (options: readonly ConfigOption[]) => options.find((o) => o.type === "select" && o.category === "thought_level")
export const choices = (option: ConfigOption): SelectChoice[] => (option.options ?? []).flatMap((e) => ("group" in e ? e.options : [e]))
export const currentName = (option: ConfigOption) => choices(option).find((c) => c.value === option.currentValue)?.name

interface CachedModels { readonly current?: string; readonly models: readonly SelectChoice[]; readonly efforts: Readonly<Record<string, readonly Effort[]>>; readonly defaultEfforts?: Readonly<Record<string, Effort>>; readonly modes?: readonly string[] }

export class ModelCache {
  private cached?: { readonly path: string; readonly data: CachedModels }
  constructor(private readonly path: () => string) {}

  learn(options: readonly ConfigOption[], opened: boolean): ModelOption[] {
    const model = modelOption(options)
    if (!model || typeof model.currentValue !== "string") return this.options()
    const thought = thoughtOption(options), cached = this.read()
    const efforts = { ...cached.efforts, [model.currentValue]: thought ? choices(thought).map((c) => c.value) : [] }
    const defaultEfforts = { ...(cached.defaultEfforts ?? {}) }
    if (thought && typeof thought.currentValue === "string" && (opened || !(model.currentValue in defaultEfforts))) defaultEfforts[model.currentValue] = thought.currentValue
    const current = opened ? model.currentValue : cached.current
    return this.write({ ...cached, ...(current ? { current } : {}), models: choices(model), efforts, defaultEfforts })
  }
  learnModes = (modes: readonly string[]): ModelOption[] => this.write({ ...this.read(), modes })
  modes = (): readonly string[] | undefined => this.read().modes
  /** Whether every model it lists has told its efforts. One that has none has an empty list. */
  get complete() { const { models, efforts } = this.read(); return models.length > 0 && models.every(({ value }) => efforts[value]) }
  options = (): ModelOption[] => modelOptions(this.read())
  // agy's transcript puts the effort at the end of a model's id, as in `gemini-4-neon-high`.
  name = (id: string): string => {
    const options = this.options(), named = (value: string) => options.find((o) => o.value === value)?.label
    const effort = options.flatMap((o) => o.efforts).find((e) => id.endsWith(`-${e}`))
    return named(id) ?? (effort ? named(id.slice(0, -effort.length - 1)) : undefined) ?? id
  }

  private read(): CachedModels {
    const file = this.path()
    if (this.cached?.path === file) return this.cached.data
    let data: CachedModels = { models: [], efforts: {} }
    try { if (existsSync(file)) data = parseJson<CachedModels>(readFileSync(file, "utf8")) ?? data } catch {}
    return (this.cached = { path: file, data }).data
  }
  private write(data: CachedModels): ModelOption[] { const file = this.path(); this.cached = { path: file, data }; writeJsonFile(file, data); return modelOptions(data) }
}

function modelOptions({ current, models, efforts, defaultEfforts, modes }: CachedModels): ModelOption[] {
  const permissionModes = offeredModes(modes), ids = new Set<string>(), names = new Set<string>()
  const make = (value: string, label: string, description: string, src = value): ModelOption =>
    ({ value, label, description, efforts: efforts[src] ?? [], ...(defaultEfforts?.[src] ? { defaultEffort: defaultEfforts[src] } : {}), fast: false, permissionModes })
  const runs = models.find((m) => m.value === current)?.name
  const unique = models.flatMap((m) => {
    if (ids.has(m.value)) return []
    ids.add(m.value)
    const label = names.has(m.name) ? `${m.name} (${m.value})` : m.name
    names.add(m.name)
    return [make(m.value, label, m.description ?? "")]
  })
  return [{ ...make(DEFAULT_MODEL, "Default", "", current), ...(runs ? { runs } : {}) }, ...unique]
}
