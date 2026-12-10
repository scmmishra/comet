import type { PluginSetting, PluginSettingValue } from "@comet/protocol"
import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { cometHome, readJsonFile, writeJsonFile } from "../platform/data-files"
import { isRecord } from "../platform/text"
import { settingFault } from "./manifest"

export const pluginSettingsFolder = () => join(cometHome(), "plugin-settings")
export const pluginSettingsFile = (plugin: string) => join(pluginSettingsFolder(), `${plugin}.json`)
export const hasPluginSettings = (plugin: string) => existsSync(pluginSettingsFile(plugin))
export const forgetPluginSettings = (plugin: string) => rmSync(pluginSettingsFile(plugin), { force: true })
const saved = (plugin: string): Record<string, unknown> => { const v = readJsonFile(pluginSettingsFile(plugin)); return isRecord(v) ? v : {} }

export function pluginSettingValues(plugin: string, settings: readonly PluginSetting[]): Record<string, PluginSettingValue> {
  const found = saved(plugin), values: Record<string, PluginSettingValue> = {}
  for (const s of settings) {
    const v = found[s.key]
    if (v !== undefined && !settingFault(s, v)) values[s.key] = v as PluginSettingValue
    else if (s.default !== undefined) values[s.key] = s.default
  }
  return values
}
export const missingSettings = (settings: readonly PluginSetting[], values: Readonly<Record<string, PluginSettingValue>>): PluginSetting[] =>
  settings.filter((s) => s.required && (values[s.key] === undefined || values[s.key] === ""))

export function savePluginSetting(plugin: string, settings: readonly PluginSetting[], key: string, value: PluginSettingValue) {
  const setting = settings.find((s) => s.key === key)
  if (!setting) throw new Error(`${plugin} has no setting named ${key}. It has ${settings.map((s) => s.key).join(", ") || "none"}.`)
  const fault = value === "" ? undefined : settingFault(setting, value)
  if (fault) throw new Error(`${setting.title} must be a value that ${fault}.`)
  const next = saved(plugin)
  if (value === "") delete next[key]; else next[key] = value
  writeJsonFile(pluginSettingsFile(plugin), next)
}
