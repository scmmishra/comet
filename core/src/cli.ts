import type { PluginSetting, PluginSettingValue } from "@comet/protocol"
import { resolve } from "node:path"
import { listRestoreBackups, restoreFromBackup } from "./engine/git/checkpoints"
import { setPluginOn, whereOn } from "./plugins/config"
import { addPlugin, findPlugin, linkPlugin, listPlugins, removePlugin, updatePlugins, type PluginInfo } from "./plugins/install"
import { hasPluginSettings, missingSettings, pluginSettingsFile, pluginSettingValues, savePluginSetting } from "./plugins/settings"

const USAGE = `Usage: comet plugin <command>

  add <source> [--no-input]          Install a plugin: an npm name, github:owner/repo, a git URL, a tarball or a folder.
                                     In a terminal, it asks for the plugin's settings. --no-input skips that.
  remove <name> [--purge]            Remove a plugin Comet installed or linked, and turn it off everywhere.
                                     Its settings stay for a reinstall. --purge removes them too.
  update [name…]                     Update installed plugins, all or those named.
  list                               List plugins, with their versions and where each is on.
  on <name> [--everywhere]           Turn a plugin on in this folder's project, or everywhere.
  off <name> [--everywhere]          Turn a plugin off in this folder's project, or everywhere.
  link [folder]                      Run the plugin in a folder you work in, this folder by default.
  set <name> [<key> <value>]         List a plugin's settings, or set one. An empty value clears it.

  on and off take --project <folder> to name another project. A plugin goes by its name, such as chatwoot,
  or by the package it was installed as, such as @scmmishra/chatwoot-support.`

const USAGE_RESTORE = `Usage: comet restore <command>

  list [--project <folder>]           List the snapshots Comet saved before it restored files, newest first.
  undo [commit] [--project <folder>]  Put the files back as a snapshot holds them, the newest by default.
                                      A commit may be shortened, as \`list\` shows it.

  Both work on this folder's repo unless --project names another folder.`

const OPTIONS: Record<string, readonly string[]> = { add: ["--no-input"], remove: ["--purge"], on: ["--everywhere", "--project"], off: ["--everywhere", "--project"] }
const here = () => process.env.PWD ?? process.cwd()
const shownValue = (v: PluginSettingValue | undefined) => (v === undefined ? "not set" : typeof v === "boolean" ? (v ? "yes" : "no") : JSON.stringify(v))

function describe(plugin: PluginInfo): string {
  const { manifest } = plugin, where = whereOn(plugin.name), settings = manifest?.settings ?? []
  const head = [plugin.name, manifest?.title && manifest.title !== plugin.name ? `(${manifest.title})` : undefined, manifest?.version].filter(Boolean).join(" ")
  const from = plugin.kind === "local" ? "made by hand" : `${plugin.kind} from ${plugin.source}`
  const on = where.everywhere ? "on everywhere" : where.projects.length ? `on in ${where.projects.join(", ")}` : "off"
  const missing = missingSettings(settings, pluginSettingValues(plugin.name, settings))
  return [head, `  ${from}, ${on}`, ...(missing.length ? [`  needs setup: ${missing.map((s) => s.title).join(", ")}. Run \`comet plugin set ${plugin.name}\`.`] : []), ...(plugin.error ? [`  cannot run: ${plugin.error}`] : [])].join("\n")
}

function typedValue(setting: PluginSetting, typed: string): PluginSettingValue {
  if (setting.type !== "boolean" || typed === "") return typed
  if (/^(true|yes|y|on)$/i.test(typed)) return true
  if (/^(false|no|n|off)$/i.test(typed)) return false
  throw new Error(`${setting.title} is a switch: answer yes or no.`)
}

function askSettings(name: string, settings: readonly PluginSetting[]) {
  if (!settings.length) return
  console.log(`${name} has settings. Press Enter to keep what is shown, or Ctrl-C to skip the rest.`)
  // Bun's prompt answers null on Ctrl-C, then the signal arrives. Without a handler, it would end the process.
  const ignore = () => {}
  process.on("SIGINT", ignore)
  try {
    for (const setting of settings) {
      const now = pluginSettingValues(name, settings)[setting.key]
      const hint = [setting.description, setting.type === "select" ? `One of ${setting.options.join(", ")}.` : undefined, setting.type === "boolean" ? "Yes or no." : undefined].filter(Boolean).join(" ")
      if (hint) console.log(`  ${hint}`)
      for (;;) {
        const answer = prompt(`${setting.title}${setting.required ? " (required)" : ""} [${shownValue(now)}]:`)
        if (answer === null) return console.log(`\nSkipped the rest. ${name} is installed. Set its settings with \`comet plugin set ${name}\`.`)
        const typed = answer.trim()
        if (!typed) break
        try { savePluginSetting(name, settings, setting.key, typedValue(setting, typed)); break } catch (error) { console.log(`  ${(error as Error).message}`) }
      }
    }
  } finally {
    setTimeout(() => process.off("SIGINT", ignore), 0)
  }
}

function parseArgs(args: string[], allowed: readonly string[], label: string, usage: string) {
  const unknown = args.filter((a) => a.startsWith("--") && !allowed.includes(a))
  if (unknown.length) throw new Error(`${label} takes no ${unknown.join(" or ")}.\n\n${usage}`)
  return args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--project")
}

async function plugin([command, ...args]: string[]): Promise<string> {
  const names = parseArgs(args, OPTIONS[command ?? ""] ?? [], command ?? "", USAGE)
  const one = (what: string) => { if (!names[0]) throw new Error(`Name ${what}.\n\n${USAGE}`); return names[0] }
  switch (command) {
    case "add": {
      const added = await addPlugin(one("what to install")), settings = added.manifest?.settings ?? []
      console.log(`Installed ${added.name}${added.manifest?.version ? ` ${added.manifest.version}` : ""}.`)
      if (process.stdin.isTTY && !args.includes("--no-input")) askSettings(added.name, settings)
      else if (settings.length) console.log(`Set its settings with \`comet plugin set ${added.name}\`.`)
      return `Turn it on with \`comet plugin on ${added.name}\`.`
    }
    case "set": {
      const found = findPlugin(one("the plugin whose settings to show or set")), settings = found.manifest?.settings ?? [], [, key, ...words] = names
      if (!key) {
        if (!settings.length) return `${found.name} has no settings.`
        const values = pluginSettingValues(found.name, settings)
        return settings.map((s) => `${s.key}  ${s.title}${s.required ? " (required)" : ""}: ${shownValue(values[s.key])}${s.description ? `\n  ${s.description}` : ""}`).join("\n")
      }
      const setting = settings.find((f) => f.key === key)
      savePluginSetting(found.name, settings, key, setting ? typedValue(setting, words.join(" ")) : words.join(" "))
      return `Saved ${setting?.title ?? key} for ${found.name}.`
    }
    case "remove": {
      const { name } = findPlugin(one("the plugin to remove")), purge = args.includes("--purge")
      await removePlugin(name, { purge })
      return purge || !hasPluginSettings(name) ? `Removed ${name}.` : `Removed ${name}. Its settings stay in ${pluginSettingsFile(name)}, for a reinstall. Remove them too with \`comet plugin remove ${name} --purge\`.`
    }
    case "update": {
      const updated = await updatePlugins(names.length ? names : undefined)
      return updated.length ? updated.map(({ name, from, to }) => (from === to ? `${name} is up to date${to ? ` at ${to}` : ""}.` : `${name}: ${from ?? "?"} → ${to ?? "?"}`)).join("\n") : "No plugin was installed by Comet, so none was updated."
    }
    case "list": {
      const plugins = listPlugins()
      return plugins.length ? plugins.map(describe).join("\n") : "No plugins. Install one with `comet plugin add <source>`."
    }
    case "on":
    case "off": {
      const { name } = findPlugin(one(`the plugin to turn ${command}`)), at = args.indexOf("--project")
      const project = args.includes("--everywhere") ? undefined : resolve(at >= 0 && args[at + 1] ? args[at + 1]! : here())
      setPluginOn(name, command === "on", project)
      return `${name} is ${command} ${project ? `in ${project}` : "everywhere"}.`
    }
    case "link": {
      const linked = linkPlugin(names[0] ?? here())
      return `Linked ${linked.name} to ${linked.source}. Turn it on with \`comet plugin on ${linked.name}\`.`
    }
    default: return USAGE
  }
}

async function restore([command, ...args]: string[]): Promise<string> {
  const words = parseArgs(args, ["--project"], "restore", USAGE_RESTORE), at = args.indexOf("--project")
  if (at >= 0 && !args[at + 1]) throw new Error(`Name the folder after --project.\n\n${USAGE_RESTORE}`)
  const dir = resolve(at >= 0 ? args[at + 1]! : here())
  if (command === "list") {
    const backups = await listRestoreBackups(dir)
    return backups.length ? [...backups].reverse().map((b) => `${b.commit.slice(0, 8)}  ${b.ref}`).join("\n") : "No pre-restore backups found."
  }
  if (command === "undo") return `Restored files from pre-restore backup ${(await restoreFromBackup(dir, words[0])).commit.slice(0, 8)} in ${dir}.`
  return USAGE_RESTORE
}

const [group, ...rest] = process.argv.slice(2)
try {
  if (group === "plugin") console.log(await plugin(rest))
  else if (group === "restore") console.log(await restore(rest))
  else throw new Error(`${USAGE}\n\n${USAGE_RESTORE}`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
