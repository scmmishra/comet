import { PLUGIN_NAME } from "@comet/protocol"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { mainCheckout, samePath } from "../platform/checkouts"
import { cometHome, deepFreeze, fileStamp, writeJsonFile } from "../platform/data-files"
import { isRecord } from "../platform/text"

type Config = { readonly everywhere: readonly string[]; readonly projects: Readonly<Record<string, readonly string[]>> }
type MutableConfig = { everywhere: string[]; projects: Record<string, string[]> }
const configFile = () => join(cometHome(), "plugins.json")
const abbreviateHome = (d: string) => (d === homedir() || d.startsWith(`${homedir()}/`) ? `~${d.slice(homedir().length)}` : d)
const expandHome = (d: string) => (d === "~" || d.startsWith("~/") ? join(homedir(), d.slice(1)) : d).replace(/(.)\/+$/, "$1")
const isAt = (saved: string, dir: string) => samePath(expandHome(saved), dir)
let cached: { readonly file: string; readonly stamp: string; readonly value: Config } | undefined

function readConfig(): Config {
  const file = configFile(), stamp = fileStamp(file)
  if (cached?.file === file && cached.stamp === stamp) return cached.value
  if (stamp === "missing") return (cached = { file, stamp, value: deepFreeze({ everywhere: [], projects: {} }) }).value
  let saved: unknown
  try { saved = JSON.parse(readFileSync(file, "utf8")) } catch { throw new Error(`${file} is not valid JSON, so no plugin is on.`) }
  const broken = (why: string) => new Error(`${file} ${why}, so no plugin is on.`)
  if (!isRecord(saved)) throw broken("must hold an object")
  if (saved.projects !== undefined && !isRecord(saved.projects)) throw broken("must map projects to lists")
  const names = (v: unknown, where: string): string[] => {
    if (v === undefined) return []
    if (!Array.isArray(v)) throw broken(`lists ${where} as something other than an array`)
    for (const n of v) if (typeof n !== "string" || !PLUGIN_NAME.test(n)) throw broken(`names a plugin ${JSON.stringify(n)} in ${where}. A name is lowercase letters, digits, - and _`)
    return v
  }
  const projects = Object.fromEntries(Object.entries((saved.projects as Record<string, unknown>) ?? {}).map(([f, l]) => [f, names(l, f)]))
  return (cached = { file, stamp, value: deepFreeze({ everywhere: names(saved.everywhere, "everywhere"), projects }) }).value
}

function mutateConfig(mutate: (saved: MutableConfig) => void) {
  const cur = readConfig(), saved: MutableConfig = { everywhere: [...cur.everywhere], projects: Object.fromEntries(Object.entries(cur.projects).map(([k, v]) => [k, [...v]])) }
  mutate(saved)
  for (const [f, l] of Object.entries(saved.projects)) if (l.length === 0) delete saved.projects[f]
  writeJsonFile(configFile(), saved); cached = undefined
}

export function requirePluginName(name: string) {
  if (typeof name !== "string" || !PLUGIN_NAME.test(name)) {
    throw new Error(`${String(name)} is not a plugin name. A name is lowercase letters, digits, - and _.`)
  }
}

/** A worktree has the plugins of its main checkout. An earlier Comet turned plugins on under the worktree's own path, which still counts there. */
export const pluginsOn = (project: string): string[] => { const s = readConfig(), main = mainCheckout(project); return [...new Set([...s.everywhere, ...Object.entries(s.projects).flatMap(([f, l]) => (isAt(f, main) || isAt(f, project) ? l : []))])] }
export function setPluginOn(plugin: string, on: boolean, project?: string) {
  requirePluginName(plugin)
  const change = (list: string[]) => (on ? [...new Set([...list, plugin])] : list.filter((n) => n !== plugin))
  mutateConfig((s) => {
    if (project === undefined) return void (s.everywhere = change(s.everywhere))
    const main = mainCheckout(project), saved = Object.keys(s.projects), key = saved.find((f) => isAt(f, main)) ?? abbreviateHome(main)
    for (const k of on ? [key] : saved.filter((f) => isAt(f, main) || isAt(f, project))) s.projects[k] = change(s.projects[k] ?? [])
  })
}
export function forgetPlugin(plugin: string) {
  requirePluginName(plugin)
  if (existsSync(configFile())) mutateConfig((s) => { s.everywhere = s.everywhere.filter((n) => n !== plugin); for (const [f, l] of Object.entries(s.projects)) s.projects[f] = l.filter((n) => n !== plugin) })
}
export const whereOn = (plugin: string) => { const s = readConfig(); return { everywhere: s.everywhere.includes(plugin), projects: Object.entries(s.projects).flatMap(([f, l]) => (l.includes(plugin) ? [expandHome(f)] : [])) } }
export const enabledPlugins = (): Set<string> => { try { const s = readConfig(); return new Set([...s.everywhere, ...Object.values(s.projects).flat()]) } catch { return new Set() } }
export const pluginProjects = (): string[] => { try { return Object.keys(readConfig().projects).map(expandHome) } catch { return [] } }
