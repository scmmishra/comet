import type { CoreMessage, PluginListing, PluginSettingValue } from "@comet/protocol"
import { requireProjectFolder } from "../engine/project/project-path"
import { errorMessage } from "../platform/errors"
import { actionQueue, type Send } from "../platform/handlers"
import { requirePluginName, setPluginOn, whereOn } from "./config"
import { addPlugin, availableUpdate, listPlugins, removePlugin, updatePlugins } from "./install"
import { missingSettings, pluginSettingValues, savePluginSetting } from "./settings"

export function pluginListings(updates: ReadonlyMap<string, string | undefined> = new Map()): PluginListing[] {
  return listPlugins().map(({ name, kind, source, manifest, error }) => {
    const update = updates.get(name), settings = manifest?.settings ?? [], values = pluginSettingValues(name, settings)
    return {
      name, kind, ...(source ? { source } : {}), ...(manifest?.title ? { title: manifest.title } : {}), ...(manifest?.version ? { version: manifest.version } : {}),
      ...(manifest?.description ? { description: manifest.description } : {}), ...(error ? { error } : {}), ...(update ? { update } : {}),
      ...whereOn(name), settings, values, missing: missingSettings(settings, values).map((s) => s.key),
    }
  })
}

export function pluginManager(broadcast: Send) {
  const checked = new Map<string, { update?: string; at: number }>()
  const listing = (): CoreMessage => {
    try { return { type: "plugins", plugins: pluginListings(new Map([...checked].map(([n, f]) => [n, f.update]))) } } catch (error) { return { type: "plugins", plugins: [], problem: errorMessage(error) } }
  }
  const announce = () => broadcast(listing()), run = actionQueue(broadcast, announce)
  let checking: Promise<void> | undefined
  const checkUpdates = () => (checking ??= (async () => {
    const stale = listPlugins().filter((p) => p.kind === "installed" && Date.now() - (checked.get(p.name)?.at ?? 0) > 10 * 60_000)
    const found = await Promise.all(stale.map(async (p) => [p.name, await availableUpdate(p).catch(() => undefined)] as const))
    const changed = found.some(([name, update]) => checked.get(name)?.update !== update)
    for (const [name, update] of found) checked.set(name, { ...(update ? { update } : {}), at: Date.now() })
    if (changed) announce()
  })().finally(() => (checking = undefined)))
  return {
    announce,
    list: (reply: Send) => { reply(listing()); void checkUpdates().catch(() => undefined) },
    add: (source: string, reply: Send) => run(`Comet could not install ${source}`, async () => `Installed ${(await addPlugin(source)).name}.`, reply),
    remove: (name: string, reply: Send) => run(`Comet could not remove ${name}`, async () => { requirePluginName(name); await removePlugin(name); checked.delete(name); return `Removed ${name}.` }, reply),
    update: (names: readonly string[] | undefined, reply: Send) => run("Comet could not update the plugins", async () => {
      const updated = await updatePlugins(names); for (const { name } of updated) checked.delete(name)
      const changed = updated.filter(({ from, to }) => from !== to)
      return changed.length ? `Updated ${changed.map(({ name, to }) => `${name} to ${to}`).join(", ")}.` : "The plugins are up to date."
    }, reply),
    setting: (name: string, key: string, value: PluginSettingValue, reply: Send) => run(`Comet could not save ${key} for ${name}`, () => {
      const plugin = listPlugins().find((p) => p.name === name)
      if (!plugin) throw new Error(`No plugin named ${name} is installed.`)
      savePluginSetting(name, plugin.manifest?.settings ?? [], key, value); return undefined
    }, reply),
    toggle: (name: string, on: boolean, project: string | undefined, reply: Send) => run(`Comet could not turn ${name} ${on ? "on" : "off"}`, () => {
      requirePluginName(name)
      if (on && project !== undefined) requireProjectFolder(project)
      setPluginOn(name, on, project); return `${name} is ${on ? "on" : "off"} ${project ? `in ${project}` : "everywhere"}.`
    }, reply),
  }
}
