import { existsSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"

const USAGE = `Usage: comet [folder] [message]
       comet <command>

  comet                              Open this folder in a new tab.
  comet ~/code/repo                  Open that folder.
  comet "Fix the tests"              Open this folder, and send the message to the default agent.
  comet ~/code/repo "Fix the tests"  Open that folder, and send the message there.

  plugin                             Install, update and remove plugins, and turn them on and off.
  restore                            Undo a file restore.
  core                               Show, start and stop the core, which runs the agents.

  -h, --help                         Show this help, or a command's, as in \`comet core --help\`.
  -v, --version                      Show Comet's version.

  A message needs no quotes: comet fix the tests. Comet sends no message that starts with an option,
  or with a path where nothing is. It also takes a first word for a folder or a command, unless
  another plain word follows it. Each is likely a mistake.
  To send a word or a path anyway, name the folder first: comet . continue`

const USAGE_PLUGIN = `Usage: comet plugin <command>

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

const USAGE_CORE = `Usage: comet core <command>

  status [--json]                    Show whether the core runs, with its pid, version, turns and clients.
  start                              Start the core if it does not run.
  stop [--when-idle]                 Stop the core. --when-idle lets running turns finish first.
  restart [--when-idle | --force]    Stop the core and start it again. With running turns, it needs
                                     --when-idle to wait for them or --force to cut them off.
  install-service                    Have launchd start the core at login and restart it after a crash.
  uninstall-service [--force]        Remove that. It stops a core launchd runs, and with running turns it needs --force.`

interface Takes {
  readonly options?: readonly string[]
  /** What its first word names, if it needs one. */
  readonly needs?: string
  /** The most words it takes, none by default. */
  readonly words?: number
}

const GROUPS = {
  plugin: {
    usage: USAGE_PLUGIN,
    commands: {
      add: { needs: "what to install", words: 1, options: ["--no-input"] },
      remove: { needs: "the plugin to remove", words: 1, options: ["--purge"] },
      update: { words: Infinity },
      list: {},
      on: { needs: "the plugin to turn on", words: 1, options: ["--everywhere", "--project"] },
      off: { needs: "the plugin to turn off", words: 1, options: ["--everywhere", "--project"] },
      link: { words: 1 },
      set: { needs: "the plugin whose settings to show or set", words: Infinity },
    },
  },
  restore: { usage: USAGE_RESTORE, commands: { list: { options: ["--project"] }, undo: { words: 1, options: ["--project"] } } },
  core: {
    usage: USAGE_CORE,
    commands: {
      status: { options: ["--json"] }, start: {}, stop: { options: ["--when-idle", "--restart"] }, restart: { options: ["--when-idle", "--force"] },
      "install-service": {}, "uninstall-service": { options: ["--force"] },
    },
  },
} as const satisfies Record<string, { readonly usage: string; readonly commands: Record<string, Takes> }>

type Group = keyof typeof GROUPS

export interface GroupCommand<G extends Group> {
  readonly do: G
  readonly command: keyof (typeof GROUPS)[G]["commands"]
  readonly words: readonly string[]
  readonly options: readonly string[]
  readonly project?: string
}

export type CommandLine =
  | { readonly do: "help"; readonly usage: string }
  | { readonly do: "version" }
  | { readonly do: "open"; readonly folder: string; readonly message?: string }
  | { [G in Group]: GroupCommand<G> }[Group]

const isOption = (arg: string) => arg.trimStart().startsWith("-")
// A long message is no valid path, and stat throws on one.
const isFolder = (path: string) => { try { return statSync(path).isDirectory() } catch { return false } }

function answered(options: readonly string[], usage: string): CommandLine | undefined {
  if (options.some((o) => o === "-h" || o === "--help")) return { do: "help", usage }
  if (options.some((o) => o === "-v" || o === "--version")) return { do: "version" }
  return undefined
}

function parseCommand(group: Group, [command, ...args]: readonly string[]): CommandLine {
  const { usage } = GROUPS[group], commands: Record<string, Takes> = GROUPS[group].commands
  const fail = (why: string) => new Error(`${why}\n\n${usage}`)
  if (command === undefined) return { do: "help", usage }
  // A setting's value may start with a dash.
  const [parsed, value] = group === "plugin" && command === "set" ? [args.slice(0, 2), args.slice(2)] : [args, []]
  const options = parsed.filter(isOption), answer = answered([command, ...options], usage)
  if (answer) return answer
  if (!Object.hasOwn(commands, command)) throw fail(`comet ${group} has no command ${command}.`)
  const { options: known = [], needs, words: most = 0 } = commands[command]!, unknown = options.filter((o) => !known.includes(o))
  if (unknown.length) throw fail(`${command} takes no ${unknown.join(" or ")}.`)
  const at = parsed.indexOf("--project"), project = at < 0 ? undefined : parsed[at + 1]
  if (at >= 0 && (!project || isOption(project))) throw fail("Name the folder after --project.")
  const words = [...parsed.filter((a, i) => !isOption(a) && parsed[i - 1] !== "--project"), ...value]
  if (needs && !words.length) throw fail(`Name ${needs}.`)
  if (words.length > most) throw fail(`${command} takes no ${words.slice(most).join(" ")}.`)
  return { do: group, command, words, options, ...(project ? { project } : {}) } as CommandLine
}

const WORD = /^(?!\.\.?$)[\w.-]+$/
// `~/x`, `./x`, `/x/y` and `x/y`, but not the slash command `/x`, the mention `@x/y` or a URL.
const PATH = /^(?:~[^\s/]*|\.\.?|\/[^\s/]+)\/|^[^\s/:@]+\/[^\s:]*$/

/** Reads what the user typed after `comet`, and throws on a mistake, so none of them reaches an agent. */
export function parseCommandLine(args: readonly string[], cwd: string): CommandLine {
  // An empty argument comes from a script's empty variable.
  const typed = args.filter((arg) => arg.trim()), [first = "", ...rest] = typed, next = rest[0]
  if (Object.hasOwn(GROUPS, first)) return parseCommand(first as Group, rest)
  // The first word of `comet test the login` is also a folder in many projects, so a plain word after it makes it part of a message.
  const last = next === undefined || isOption(next), word = WORD.test(first), names = !word || last || /\s/.test(next)
  // The shell leaves a quoted ~ alone.
  const place = (path: string) => resolve(cwd, path.replace(/^~(?=\/|$)/, homedir()))
  const named = names && !isOption(first) && isFolder(place(first)), said = named ? rest : typed
  if (said[0] !== undefined && isOption(said[0])) {
    const answer = answered(said.filter(isOption), USAGE)
    if (answer) return answer
    throw new Error(`Comet has no option ${said[0]}, and a message cannot start with a dash. Run \`comet --help\` to see what it takes.`)
  }
  if (!named) {
    const start = first.split(/\s/, 1)[0]!, sendAnyway = "To send it as a message, name the folder first: comet . "
    if (PATH.test(first) && ((last && start === first) || !existsSync(place(start)))) throw new Error(`There is no folder at ${first}. ${sendAnyway}…`)
    if (word && names) throw new Error(`Comet has no command ${first}, and there is no folder with that name here. ${sendAnyway}${first}`)
  }
  return { do: "open", folder: named ? place(first) : cwd, ...(said.length ? { message: said.join(" ").trim() } : {}) }
}
