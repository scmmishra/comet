import type { PluginSetting, PluginSettingValue } from "@comet/protocol"
import { existsSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import cargo from "../../native/Cargo.toml"
import { listRestoreBackups, restoreFromBackup } from "./engine/git/checkpoints"
import { saveLaunchPrompt } from "./engine/project/launch"
import { parseCommandLine, type GroupCommand } from "./platform/command-line"
import { appFolder, CORE_ARGS, CORE_ROOT } from "./platform/core-files"
import { spawnSync } from "./platform/environment"
import { defaultSocketPath, serviceSocketPath } from "./platform/socket"
import { coreLogPath, launchAgentPath, loadLaunchAgent, queryCoreStatus, startDetachedCore, startServiceCore, stopCoreOverSocket, unloadLaunchAgent, waitForCoreStop, writeLaunchAgent, type CoreStatus } from "./platform/service"
import { setPluginOn, whereOn } from "./plugins/config"
import { addPlugin, findPlugin, linkPlugin, listPlugins, removePlugin, updatePlugins, type PluginInfo } from "./plugins/install"
import { hasPluginSettings, missingSettings, pluginSettingsFile, pluginSettingValues, savePluginSetting } from "./plugins/settings"

// Exit code for a refusal that protects running turns, so a script can tell it from a failure.
const EXIT_REFUSED = 2
const INSTALLED_APP = "/Applications/Comet.app"
const NOT_RUNNING = "Comet core is not running."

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

async function plugin({ command, words: names, options, project, usage }: GroupCommand<"plugin">): Promise<string> {
  const one = (what: string) => { if (!names[0]) throw new Error(`Name ${what}.\n\n${usage}`); return names[0] }
  switch (command) {
    case "add": {
      const added = await addPlugin(one("what to install")), settings = added.manifest?.settings ?? []
      console.log(`Installed ${added.name}${added.manifest?.version ? ` ${added.manifest.version}` : ""}.`)
      if (process.stdin.isTTY && !options.includes("--no-input")) askSettings(added.name, settings)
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
      const { name } = findPlugin(one("the plugin to remove")), purge = options.includes("--purge")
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
      const { name } = findPlugin(one(`the plugin to turn ${command}`)), dir = options.includes("--everywhere") ? undefined : resolve(project ?? here())
      setPluginOn(name, command === "on", dir)
      return `${name} is ${command} ${dir ? `in ${dir}` : "everywhere"}.`
    }
    case "link": {
      const linked = linkPlugin(names[0] ?? here())
      return `Linked ${linked.name} to ${linked.source}. Turn it on with \`comet plugin on ${linked.name}\`.`
    }
  }
}

async function restore({ command, words, project }: GroupCommand<"restore">): Promise<string> {
  const dir = resolve(project ?? here())
  if (command === "undo") return `Restored files from pre-restore backup ${(await restoreFromBackup(dir, words[0])).commit.slice(0, 8)} in ${dir}.`
  const backups = await listRestoreBackups(dir)
  return backups.length ? [...backups].reverse().map((b) => `${b.commit.slice(0, 8)}  ${b.ref}`).join("\n") : "No pre-restore backups found."
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`
const describeCore = (s: CoreStatus, socket: string) => `Running (pid ${s.pid}, v${s.version}, ${plural(s.activeTurns, "active turn")}, ${plural(s.clients, "client")}, socket ${socket})${s.draining ? ", draining" : ""}`

class Exit extends Error {
  constructor(message: string, readonly code: number) { super(message) }
}

// launchd runs the core on the standard socket. A core on another socket or instance, as in a test, starts detached.
async function startCore(socket: string) {
  const viaService = socket === serviceSocketPath() && existsSync(launchAgentPath())
  return viaService ? startServiceCore(socket) : startDetachedCore({ coreArgs: CORE_ARGS, cwd: CORE_ROOT, socketPath: socket })
}

async function startedStatus(socket: string) {
  await startCore(socket)
  const now = await queryCoreStatus(socket)
  if (!now) throw new Error(`Comet core did not answer after it started. Its log is ${coreLogPath(socket)}.`)
  return describeCore(now.status, socket)
}

async function core({ command, options }: GroupCommand<"core">): Promise<string> {
  const socket = defaultSocketPath(), whenIdle = options.includes("--when-idle"), force = options.includes("--force"), forRestart = options.includes("--restart")
  switch (command) {
    case "status": {
      const found = await queryCoreStatus(socket)
      if (options.includes("--json")) {
        if (!found) throw new Exit(JSON.stringify({ running: false }), 1)
        const { type: _, ...status } = found.status
        return JSON.stringify({ running: true, socket, ...status })
      }
      if (!found) throw new Exit(NOT_RUNNING, 1)
      return describeCore(found.status, socket)
    }
    case "start": return startedStatus(socket)
    case "stop": {
      const stopped = await stopCoreOverSocket(socket, { whenIdle, restart: forRestart })
      if (!stopped) return NOT_RUNNING
      if (!stopped.stopped && whenIdle) return `Comet core stops once its ${plural(stopped.activeTurns, "active turn")} finish.`
      if (!stopped.stopped) throw new Error(`Comet core did not stop in time. Its log is ${coreLogPath(socket)}.`)
      return "Stopped Comet core."
    }
    case "restart": {
      const found = await queryCoreStatus(socket)
      if (found) {
        const busy = found.status.activeTurns
        if (busy > 0 && !whenIdle && !force) throw new Exit(`Comet core has ${plural(busy, "active turn")}. Pass --when-idle to wait for them, or --force to cut them off.`, EXIT_REFUSED)
        // Without --force, stop when idle so a turn that starts after the status check is never cut off.
        const stopped = await stopCoreOverSocket(socket, { whenIdle: !force, restart: true })
        if (stopped && !stopped.stopped) {
          if (!whenIdle && !force) throw new Exit(`Comet core has ${plural(stopped.activeTurns, "active turn")} and is draining cleanly once they finish.`, EXIT_REFUSED)
          if (whenIdle) console.log(`Waiting for ${plural(stopped.activeTurns, "active turn")} to finish…`)
          if (!(await waitForCoreStop(socket, whenIdle ? undefined : 5_000))) throw new Error(`Comet core did not stop in time. Its log is ${coreLogPath(socket)}.`)
        }
      }
      return startedStatus(socket)
    }
    case "install-service": {
      const plist = launchAgentPath(), serviceSocket = serviceSocketPath()
      writeLaunchAgent({ plistPath: plist, bun: process.execPath, coreDir: CORE_ROOT, coreArgs: CORE_ARGS, logPath: coreLogPath(serviceSocket) })
      // Loading the job starts a core. With one running already, the second would exit, so the job loads at the next start.
      if (await queryCoreStatus(serviceSocket)) return `Wrote ${plist}. launchd takes it over the next time the core starts.`
      loadLaunchAgent(plist)
      return `Installed ${plist} and started Comet core.`
    }
    case "uninstall-service": {
      const plist = launchAgentPath()
      if (!existsSync(plist)) return "The Comet core service is not installed."
      const found = await queryCoreStatus(serviceSocketPath())
      if (found && found.status.activeTurns > 0 && !force) throw new Exit(`Comet core has ${plural(found.status.activeTurns, "active turn")}, and removing the service may stop it. Pass --force to remove it anyway.`, EXIT_REFUSED)
      unloadLaunchAgent()
      rmSync(plist, { force: true })
      return `Removed ${plist}.`
    }
  }
}

// `open` hands the link to the Comet that runs, or starts it. -a names the app, so another Comet.app on the Mac, such as a build in dist, never takes it.
function openTab(folder: string, message?: string) {
  const link = `comet://open?dir=${encodeURIComponent(folder)}${message ? `&prompt=${saveLaunchPrompt(message)}` : ""}`
  const { exitCode } = spawnSync(["open", "-a", appFolder() ?? INSTALLED_APP, link], { stdout: "inherit", stderr: "inherit" })
  if (exitCode !== 0) process.exit(exitCode ?? 1)
}

try {
  const line = parseCommandLine(process.argv.slice(2), here())
  if (line.do === "open") openTab(line.folder, line.message)
  else if (line.do === "help") console.log(line.usage)
  else if (line.do === "version") console.log(`Comet ${cargo.package.version}`)
  else console.log(await (line.do === "plugin" ? plugin(line) : line.do === "restore" ? restore(line) : core(line)))
} catch (error) {
  if (error instanceof Exit) {
    console.log(error.message)
    process.exit(error.code)
  }
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
