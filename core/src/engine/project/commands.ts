import type { CommandInfo, CommandProcess, CommandRun, SpaceCommand } from "@comet/protocol"
import { spawn, type ChildProcess } from "node:child_process"
import { readFileSync } from "node:fs"
import { projectDataPath, writeJsonFile } from "../../platform/data-files"
import { loginShell } from "../../platform/shell"
import { isInside, mainCheckout } from "../git/worktrees"

const IDLE: CommandRun = { state: "idle" }
/** The exit code a shell gives a command it cannot start. */
const CANNOT_START = 127

const commandsPath = (dir: string) => projectDataPath("commands", dir)

/**
 * A checkout's saved commands, such as a dev server, which its worktrees share. They are kept in one
 * file, under the main checkout. Each folder that shows them watches for a change.
 */
class SavedCommands {
  private saved: SpaceCommand[]
  private readonly watchers: (() => void)[] = []

  constructor(private readonly main: string) {
    this.saved = loadCommands(main)
  }

  get list(): readonly SpaceCommand[] {
    return this.saved
  }

  watch(changed: () => void) {
    this.watchers.push(changed)
  }

  /**
   * Replaces the commands in `replacing` with `processes`, in their place, after Rune's editor. One
   * process saves as a plain command called `name`. Several save as a group called `name`, each under
   * its own name. A process keeps its id, and so its runs, when it replaces a command with that id.
   */
  save(name: string, processes: readonly CommandProcess[], replacing: readonly string[]) {
    const saved = draftCommands(name, processes, new Set(replacing))
    const at = this.saved.findIndex((command) => replacing.includes(command.id))
    const rest = this.saved.filter((command) => !replacing.includes(command.id))
    const index = at < 0 ? rest.length : this.saved.slice(0, at).filter((command) => !replacing.includes(command.id)).length
    this.saved = [...rest.slice(0, index), ...saved, ...rest.slice(index)]
    this.persist()
  }

  /** Removes commands, such as every command in a group. */
  remove(ids: readonly string[]) {
    this.saved = this.saved.filter((command) => !ids.includes(command.id))
    this.persist()
  }

  private persist() {
    writeJsonFile(commandsPath(this.main), this.saved)
    for (const changed of this.watchers) changed()
  }
}

/**
 * A folder's commands and their runs. The list is its checkout's, but a command runs in the background
 * in this folder, with its output discarded, so a worktree's runs are its own.
 */
export class Commands {
  private runs = new Map<string, CommandRun>()
  private processes = new Map<string, ChildProcess>()

  constructor(
    private readonly dir: string,
    private readonly saved: SavedCommands,
    /** Called after any change to the list or to a run. */
    private readonly changed: (commands: readonly CommandInfo[]) => void,
  ) {
    saved.watch(() => this.savedChanged())
  }

  list(): CommandInfo[] {
    return this.saved.list.map((command) => ({ ...command, run: this.runs.get(command.id) ?? IDLE }))
  }

  save(name: string, processes: readonly CommandProcess[], replacing: readonly string[]) {
    this.saved.save(name, processes, replacing)
  }

  /** Removes commands, stopping those that run in any folder. */
  remove(ids: readonly string[]) {
    this.saved.remove(ids)
  }

  /** Runs the commands that are not running. */
  run(ids: readonly string[]) {
    for (const id of ids) this.start(id)
  }

  stop(ids: readonly string[]) {
    for (const id of ids) this.end(id)
  }

  stopAll() {
    this.stop([...this.processes.keys()])
  }

  private start(id: string) {
    const command = this.saved.list.find((found) => found.id === id)
    if (!command || this.processes.has(id)) return
    const [shell, ...args] = loginShell(command.command)
    // A process group of its own, so Stop also ends the processes the command starts, such as a dev server's workers.
    const child = spawn(shell!, args, {
      cwd: this.dir,
      env: { ...process.env, COMET_SPACE_ROOT: this.dir },
      stdio: "ignore",
      detached: true,
    })
    this.processes.set(id, child)
    this.setRun(id, { state: "running" })
    child.on("error", () => this.finish(id, child, CANNOT_START))
    child.on("exit", (code, signal) => this.finish(id, child, code ?? (signal ? 1 : 0)))
  }

  private end(id: string) {
    const child = this.processes.get(id)
    if (!child) return
    // Dropped first, so the exit that follows reads as a stop, not a failure.
    this.processes.delete(id)
    this.killGroup(child)
    this.setRun(id, IDLE)
  }

  /** Stops and forgets the runs of commands the list no longer has, whichever folder edited it. */
  private savedChanged() {
    const kept = new Set(this.saved.list.map((command) => command.id))
    for (const id of [...this.runs.keys()].filter((id) => !kept.has(id))) {
      this.end(id)
      this.runs.delete(id)
    }
    this.changed(this.list())
  }

  private finish(id: string, child: ChildProcess, code: number) {
    if (this.processes.get(id) !== child) return
    this.processes.delete(id)
    this.setRun(id, code === 0 ? { state: "exited" } : { state: "failed", code })
  }

  private killGroup(child: ChildProcess) {
    if (!child.pid) return
    try {
      process.kill(-child.pid, "SIGTERM")
    } catch {
      // The group is already gone.
    }
  }

  private setRun(id: string, run: CommandRun) {
    this.runs.set(id, run)
    this.changed(this.list())
  }
}

/**
 * Each folder's commands, made the first time the folder is named. They run as long as the core. A
 * worktree, or a folder in one, shares the saved list of the matching folder in its main checkout.
 */
export class CommandsByFolder {
  private readonly folders = new Map<string, Commands>()
  private readonly lists = new Map<string, SavedCommands>()

  constructor(
    /** Called after any change to a folder's list or to one of its runs. */
    private readonly changed: (dir: string, commands: readonly CommandInfo[]) => void,
  ) {}

  of(dir: string): Commands {
    let found = this.folders.get(dir)
    if (!found) {
      found = new Commands(dir, this.listOf(dir), (list) => this.changed(dir, list))
      this.folders.set(dir, found)
    }
    return found
  }

  /** Stops the commands that run in a folder inside `root`, such as a worktree about to go. */
  stopInside(root: string) {
    for (const [dir, found] of this.folders) if (isInside(root, dir)) found.stopAll()
  }

  stopAll() {
    for (const found of this.folders.values()) found.stopAll()
  }

  private listOf(dir: string): SavedCommands {
    const main = mainCheckout(dir)
    let found = this.lists.get(main)
    if (!found) {
      found = new SavedCommands(main)
      this.lists.set(main, found)
    }
    return found
  }
}

/** The commands a draft saves as, trimmed and checked. A process keeps its id only if it replaces that command. */
function draftCommands(name: string, processes: readonly CommandProcess[], replacing: ReadonlySet<string>): SpaceCommand[] {
  const title = name.trim()
  if (!title) throw new Error("Enter a name.")
  if (!processes.length) throw new Error("Add a process.")
  const grouped = processes.length > 1
  const names = new Set<string>()
  return processes.map((process) => {
    const command = process.command.trim()
    const own = grouped ? process.name.trim() : title
    if (!command) throw new Error("Enter a command for every process.")
    if (!own) throw new Error("Name every process.")
    if (names.has(own)) throw new Error(`Two processes are named ${own}.`)
    names.add(own)
    const id = process.id && replacing.has(process.id) ? process.id : crypto.randomUUID()
    return grouped ? { id, name: own, command, group: title } : { id, name: own, command }
  })
}

function loadCommands(dir: string): SpaceCommand[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(commandsPath(dir), "utf8"))
    return Array.isArray(parsed) ? parsed.filter(isCommand) : []
  } catch {
    return []
  }
}

const isCommand = (value: unknown): value is SpaceCommand =>
  typeof value === "object" && value !== null && ["id", "name", "command"].every((key) => typeof (value as Record<string, unknown>)[key] === "string")
