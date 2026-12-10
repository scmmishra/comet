import type { PluginSetting, PluginSettingValue } from "@comet/protocol"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { cometHome, writeJsonFile } from "../platform/data-files"
import { settingFault } from "./manifest"

export const pluginSettingsFolder = () => join(cometHome(), "plugin-settings")
export const pluginSettingsFile = (plugin: string) => join(pluginSettingsFolder(), `${plugin}.json`)

function saved(plugin: string): Record<string, unknown> {
  try {
    const found = JSON.parse(readFileSync(pluginSettingsFile(plugin), "utf8"))
    return typeof found === "object" && found !== null && !Array.isArray(found) ? found : {}
  } catch {
    return {}
  }
}

export function pluginSettingValues(plugin: string, settings: readonly PluginSetting[]): Record<string, PluginSettingValue> {
  const found = existsSync(pluginSettingsFile(plugin)) ? saved(plugin) : {}
  const values: Record<string, PluginSettingValue> = {}
  for (const setting of settings) {
    const value = found[setting.key]
    if (value !== undefined && !settingFault(setting, value)) values[setting.key] = value as PluginSettingValue
    else if (setting.default !== undefined) values[setting.key] = setting.default
  }
  return values
}

export function missingSettings(settings: readonly PluginSetting[], values: Readonly<Record<string, PluginSettingValue>>): PluginSetting[] {
  return settings.filter((setting) => setting.required && (values[setting.key] === undefined || values[setting.key] === ""))
}

export function savePluginSetting(plugin: string, settings: readonly PluginSetting[], key: string, value: PluginSettingValue) {
  const setting = settings.find((found) => found.key === key)
  if (!setting) throw new Error(`${plugin} has no setting named ${key}. It has ${settings.map((found) => found.key).join(", ") || "none"}.`)
  const fault = value === "" ? undefined : settingFault(setting, value)
  if (fault) throw new Error(`${setting.title} must be a value that ${fault}.`)
  const next = saved(plugin)
  if (value === "") delete next[key]
  else next[key] = value
  writeJsonFile(pluginSettingsFile(plugin), next)
}

export const hasPluginSettings = (plugin: string) => existsSync(pluginSettingsFile(plugin))

export function forgetPluginSettings(plugin: string) {
  rmSync(pluginSettingsFile(plugin), { force: true })
}
