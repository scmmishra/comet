import { AGENTS, COLOR_THEMES, DEFAULT_SETTINGS, FOLLOW_UPS, FONT_SIZES, PERMISSION_MODES, PROJECT_COLORS, THEMES, type AgentId, type CometSettings, type ProjectSettings, type SettingsChange } from "@comet/protocol"
import { isAbsolute, join, relative } from "node:path"
import { z } from "zod"
import { cometHome, readJsonFile, writeJsonFile } from "../../platform/data-files"
import { isRecord } from "../../platform/text"
import { insideProject } from "./project-path"
import { modeFromFile, modeToFile } from "./saved-mode"

const nonEmpty = z.string().trim().min(1)
const APPEARANCE = { theme: z.enum(THEMES), colorTheme: z.enum(COLOR_THEMES), fontSize: z.number().int().min(FONT_SIZES.min).max(FONT_SIZES.max), uiFont: z.string().trim(), codeFont: z.string().trim() }
const THREADS = { agent: z.enum(AGENTS), followUp: z.enum(FOLLOW_UPS), compactIdle: z.boolean() }
const AGENT_DEFAULTS = { model: nonEmpty, effort: nonEmpty.nullable(), permissionMode: z.enum(PERMISSION_MODES) }
const projectSchemas = (dir: string) => ({
  name: z.string().transform((s) => s.trim() || null).nullable(),
  color: z.enum(PROJECT_COLORS).nullable(),
  icon: z.string().refine((v) => !isAbsolute(v) && !!insideProject(dir, v)).transform((v) => relative(dir, insideProject(dir, v)!)).nullable(),
})
const settingsPath = () => join(cometHome(), "settings.json")
const section = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {})

export const saveSettings = (settings: CometSettings) =>
  writeJsonFile(settingsPath(), { ...settings, agents: Object.fromEntries(Object.entries(settings.agents).map(([id, defaults]) => [id, modeToFile(defaults)])) })

export function loadSettings(): CometSettings {
  const raw = readJsonFile(settingsPath())
  if (!isRecord(raw)) return DEFAULT_SETTINGS
  const saved = upgrade(raw), agents = section(saved.agents)
  return {
    appearance: apply(DEFAULT_SETTINGS.appearance, section(saved.appearance), APPEARANCE, false),
    threads: apply(DEFAULT_SETTINGS.threads, section(saved.threads), THREADS, false),
    agents: Object.fromEntries(AGENTS.map((id) => [id, apply(DEFAULT_SETTINGS.agents[id], modeFromFile(section(agents[id])), AGENT_DEFAULTS, false)])) as CometSettings["agents"],
    projects: Object.fromEntries(Object.entries(section(saved.projects)).map(([dir, s]) => [dir, apply<ProjectSettings>({}, section(s), projectSchemas(dir), false)])),
  }
}

export function updateSettings(current: CometSettings, change: SettingsChange): CometSettings {
  const projects = { ...current.projects }, { project } = change
  if (project) {
    if (!isAbsolute(project.dir)) throw new Error("A project is named by its absolute folder.")
    const [base, fields] = "merge" in project ? [projects[project.dir] ?? {}, project.merge] : [{}, project.settings]
    projects[project.dir] = apply<ProjectSettings>(base, section(fields), projectSchemas(project.dir), true)
  }
  const agent = change.agent ? (z.enum(AGENTS).parse(change.agent.id) as AgentId) : undefined
  return {
    appearance: change.appearance ? apply(current.appearance, section(change.appearance), APPEARANCE, true) : current.appearance,
    threads: change.threads ? apply(current.threads, section(change.threads), THREADS, true) : current.threads,
    agents: agent ? { ...current.agents, [agent]: apply(current.agents[agent], section(change.agent!.defaults), AGENT_DEFAULTS, true) } : current.agents,
    projects,
  }
}

function upgrade(saved: Record<string, unknown>): Record<string, unknown> {
  if (!("claude" in saved)) return saved
  const { claude: old, ...rest } = saved, { followUp, compactIdle, ...defaults } = section(old)
  return { ...rest, threads: { followUp, compactIdle, ...section(saved.threads) }, agents: { claude: defaults, ...section(saved.agents) } }
}

function apply<T extends object>(base: T, change: Record<string, unknown>, schemas: Record<string, z.ZodType>, strict: boolean): T {
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  for (const [field, schema] of Object.entries(schemas)) {
    if (change[field] === undefined) continue
    const parsed = schema.safeParse(change[field])
    if (!parsed.success) { if (strict) throw new Error(parsed.error.issues[0]?.message ?? `Invalid ${field}.`); continue }
    if (parsed.data === null) delete out[field]; else out[field] = parsed.data
  }
  return out as T
}
