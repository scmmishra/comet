import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { PLUGIN_NAME, PLUGIN_SETTING_TYPES, type PluginSetting } from "@comet/protocol"

export const API_VERSION: string = JSON.parse(readFileSync(Bun.resolveSync("@comet/plugin/package.json", import.meta.dir), "utf8")).version

export interface Manifest {
  readonly name: string
  readonly title?: string
  readonly api?: string
  readonly settings: readonly PluginSetting[]
  readonly version?: string
  readonly description?: string
}

const SETTING_KEY = /^[A-Za-z][A-Za-z0-9_]*$/

function readSettings(value: unknown, file: string): PluginSetting[] {
  if (value === undefined) return []
  const broken = (why: string) => new Error(`The comet settings in ${file} ${why}.`)
  if (!Array.isArray(value)) throw broken("must be a list")
  const keys = new Set<string>()
  return value.map((entry: Record<string, unknown>) => {
    if (typeof entry !== "object" || entry === null) throw broken("must each be an object")
    const { key, title, type, description, required, options } = entry
    if (typeof key !== "string" || !SETTING_KEY.test(key)) throw broken(`need a key of letters, digits and _, not ${JSON.stringify(key)}`)
    if (keys.has(key)) throw broken(`name ${key} twice`)
    keys.add(key)
    if (typeof title !== "string" || !title) throw broken(`need a title for ${key}`)
    if (!PLUGIN_SETTING_TYPES.includes(type as PluginSetting["type"])) throw broken(`give ${key} a type of ${PLUGIN_SETTING_TYPES.join(", ")}`)
    if (description !== undefined && typeof description !== "string") throw broken(`describe ${key} with a string`)
    if (required !== undefined && typeof required !== "boolean") throw broken(`mark ${key} required with true or false`)
    if (type === "select" && (!Array.isArray(options) || options.length === 0 || options.some((option) => typeof option !== "string"))) throw broken(`list the options of ${key}`)
    const setting = {
      key,
      title,
      type,
      ...(description ? { description } : {}),
      ...(required ? { required } : {}),
      ...(type === "select" ? { options } : {}),
    } as PluginSetting
    if (entry.default !== undefined) {
      const fault = settingFault(setting, entry.default)
      if (fault) throw broken(`give ${key} a default that ${fault}`)
      return { ...setting, default: entry.default } as PluginSetting
    }
    return setting
  })
}

export function settingFault(setting: PluginSetting, value: unknown): string | undefined {
  if (setting.type === "boolean") return typeof value === "boolean" ? undefined : "is true or false"
  if (typeof value !== "string") return "is text"
  if (setting.type === "select" && !setting.options.includes(value)) return `is one of ${setting.options.join(", ")}`
  if (setting.type === "string" && value.includes("\n")) return "is one line"
  return undefined
}

export function readManifest(folder: string): Manifest | undefined {
  const file = join(folder, "package.json")
  if (!existsSync(file)) return undefined
  let saved: { comet?: unknown; version?: unknown; description?: unknown }
  try {
    saved = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    throw new Error(`${file} is not valid JSON.`)
  }
  if (saved.comet === undefined) return undefined
  const comet = saved.comet as { name?: unknown; title?: unknown; api?: unknown; settings?: unknown }
  if (typeof comet !== "object" || comet === null) throw new Error(`The comet field in ${file} must be an object.`)
  if (typeof comet.name !== "string" || !PLUGIN_NAME.test(comet.name)) throw new Error(`The comet field in ${file} must have a name of lowercase letters, digits, - and _.`)
  if (comet.title !== undefined && typeof comet.title !== "string") throw new Error(`The comet title in ${file} must be a string.`)
  if (comet.api !== undefined && typeof comet.api !== "string") throw new Error(`The comet api in ${file} must be a semver range, such as "^${API_VERSION}".`)
  return {
    name: comet.name,
    ...(comet.title ? { title: comet.title } : {}),
    ...(comet.api ? { api: comet.api } : {}),
    settings: readSettings(comet.settings, file),
    ...(typeof saved.version === "string" ? { version: saved.version } : {}),
    ...(typeof saved.description === "string" ? { description: saved.description } : {}),
  }
}

export function checkPlugin(folder: string, name: string): Manifest | undefined {
  const manifest = readManifest(folder)
  if (!manifest) return undefined
  if (manifest.name !== name) throw new Error(`The plugin in ${folder} is named ${manifest.name}, not ${name}.`)
  if (manifest.api && !Bun.semver.satisfies(API_VERSION, manifest.api)) {
    throw new Error(`${name} needs Comet's plugin API ${manifest.api}, and this Comet has ${API_VERSION}. Update Comet or the plugin.`)
  }
  return manifest
}
