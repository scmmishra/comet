import { PLUGIN_NAME, PLUGIN_SETTING_TYPES, type PluginSetting } from "@comet/protocol"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { PLUGIN_PACKAGE } from "../platform/core-files"
import { isRecord } from "../platform/text"

export const API_VERSION: string = JSON.parse(readFileSync(join(PLUGIN_PACKAGE, "package.json"), "utf8")).version
export interface Manifest { readonly name: string; readonly title?: string; readonly api?: string; readonly settings: readonly PluginSetting[]; readonly version?: string; readonly description?: string }

function readSettings(value: unknown, file: string): PluginSetting[] {
  if (value === undefined) return []
  const need = (ok: unknown, why: string) => { if (!ok) throw new Error(`The comet settings in ${file} ${why}.`) }
  need(Array.isArray(value), "must be a list")
  const keys = new Set<string>()
  return (value as unknown[]).map((entry) => {
    need(isRecord(entry), "must each be an object")
    const { key, title, type, description, required, options, default: def } = entry as Record<string, unknown>
    need(typeof key === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(key), `need a key of letters, digits and _, not ${JSON.stringify(key)}`)
    need(!keys.has(key as string), `name ${key} twice`); keys.add(key as string)
    need(typeof title === "string" && !!title, `need a title for ${key}`)
    need(PLUGIN_SETTING_TYPES.includes(type as PluginSetting["type"]), `give ${key} a type of ${PLUGIN_SETTING_TYPES.join(", ")}`)
    need(description === undefined || typeof description === "string", `describe ${key} with a string`)
    need(required === undefined || typeof required === "boolean", `mark ${key} required with true or false`)
    need(type !== "select" || (Array.isArray(options) && options.length > 0 && options.every((o) => typeof o === "string")), `list the options of ${key}`)
    const setting = { key, title, type, ...(description ? { description } : {}), ...(required ? { required } : {}), ...(type === "select" ? { options } : {}) } as PluginSetting
    if (def === undefined) return setting
    const fault = settingFault(setting, def)
    need(!fault, `give ${key} a default that ${fault}`)
    return { ...setting, default: def } as PluginSetting
  })
}

export function settingFault(setting: PluginSetting, value: unknown): string | undefined {
  if (setting.type === "boolean") return typeof value === "boolean" ? undefined : "is true or false"
  if (typeof value !== "string") return "is text"
  if (setting.type === "select" && !setting.options.includes(value)) return `is one of ${setting.options.join(", ")}`
  return setting.type === "string" && value.includes("\n") ? "is one line" : undefined
}

export function readManifest(folder: string): Manifest | undefined {
  const file = join(folder, "package.json")
  if (!existsSync(file)) return undefined
  let saved: Record<string, unknown>
  try { saved = JSON.parse(readFileSync(file, "utf8")) } catch { throw new Error(`${file} is not valid JSON.`) }
  if (saved.comet === undefined) return undefined
  const c = saved.comet
  if (!isRecord(c)) throw new Error(`The comet field in ${file} must be an object.`)
  if (typeof c.name !== "string" || !PLUGIN_NAME.test(c.name)) throw new Error(`The comet field in ${file} must have a name of lowercase letters, digits, - and _.`)
  if (c.title !== undefined && typeof c.title !== "string") throw new Error(`The comet title in ${file} must be a string.`)
  if (c.api !== undefined && typeof c.api !== "string") throw new Error(`The comet api in ${file} must be a semver range, such as "^${API_VERSION}".`)
  return { name: c.name, ...(c.title ? { title: c.title } : {}), ...(c.api ? { api: c.api } : {}), settings: readSettings(c.settings, file), ...(typeof saved.version === "string" ? { version: saved.version } : {}), ...(typeof saved.description === "string" ? { description: saved.description } : {}) }
}

export function checkPlugin(folder: string, name: string): Manifest | undefined {
  const m = readManifest(folder)
  if (!m) return undefined
  if (m.name !== name) throw new Error(`The plugin in ${folder} is named ${m.name}, not ${name}.`)
  if (m.api && !Bun.semver.satisfies(API_VERSION, m.api)) throw new Error(`${name} needs Comet's plugin API ${m.api}, and this Comet has ${API_VERSION}. Update Comet or the plugin.`)
  return m
}
