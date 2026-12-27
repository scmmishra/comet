import type { CommandInfo, CommandProcess, CommandRun, SpaceCommand } from "@comet/protocol"
import { isInside, mainCheckout } from "../../platform/checkouts"
import { projectDataPath, readJsonFile, writeJsonFile } from "../../platform/data-files"
import { interactiveShell } from "../../platform/shell"
import { isRecord } from "../../platform/text"
import type { Terminals } from "../terminal/terminals"

const GONE = "This command was deleted or changed somewhere else, so Comet did not save it. Look at the list, then edit it again."
const IDLE: CommandRun = { state: "idle" }
const commandsPath = (dir: string) => projectDataPath("commands", dir)
const isCommand = (v: unknown): v is SpaceCommand => isRecord(v) && ["id", "name", "command"].every((k) => typeof v[k] === "string")
const terminalOf = (dir: string, id: string) => `command-${Bun.hash(`${dir}\0${id}`).toString(36)}`

export interface Commands {
  list(): CommandInfo[]; save(name: string, processes: readonly CommandProcess[], replacing: readonly string[]): void
  remove(ids: readonly string[]): void; run(ids: readonly string[]): void; stop(ids: readonly string[]): void
}

interface Folder { readonly main: string; readonly commands: Commands; drop(ids: readonly string[]): void }

export class CommandsByFolder {
  private readonly folders = new Map<string, Folder>()
  private readonly lists = new Map<string, SpaceCommand[]>()
  constructor(private readonly changed: (dir: string, commands: readonly CommandInfo[]) => void, private readonly terminals: Terminals) {}

  of(dir: string): Commands {
    const existing = this.folders.get(dir)
    if (existing) return existing.commands
    const main = mainCheckout(dir)
    if (!this.lists.has(main)) { const raw = readJsonFile(commandsPath(main)); this.lists.set(main, Array.isArray(raw) ? raw.filter(isCommand) : []) }
    const runs = new Map<string, CommandRun>()
    const saved = () => this.lists.get(main) ?? []
    const list = (): CommandInfo[] => saved().map((c) => ({ ...c, run: runs.get(c.id) ?? IDLE, terminal: terminalOf(dir, c.id) }))
    const setRun = (id: string, run: CommandRun) => { runs.set(id, run); this.changed(dir, list()) }
    const end = (id: string) => {
      const terminal = terminalOf(dir, id)
      if (!this.terminals.running(terminal)) return
      this.terminals.stop(terminal)
      setRun(id, IDLE)
    }
    const start = (id: string) => {
      const command = saved().find((c) => c.id === id), terminal = terminalOf(dir, id)
      if (!command || this.terminals.running(terminal)) return
      const started = this.terminals.start(terminal, {
        command: interactiveShell(command.command), cwd: dir, env: { COMET_SPACE_ROOT: dir },
        ended: ({ code, stopped }) => { if (!stopped) setRun(id, code === 0 ? { state: "exited" } : { state: "failed", code }) },
      })
      setRun(id, started ? { state: "running" } : { state: "failed", code: 127 })
    }
    const persist = (next: SpaceCommand[]) => {
      const gone = saved().filter((c) => !next.some((n) => n.id === c.id)).map((c) => c.id)
      this.lists.set(main, next); writeJsonFile(commandsPath(main), next)
      for (const folder of this.folders.values()) if (folder.main === main) folder.drop(gone)
    }
    const commands: Commands = {
      list,
      save: (name, listIn, replacing) => {
        const cur = saved()
        if (replacing.some((id) => !cur.some((c) => c.id === id))) throw new Error(GONE)
        const next = draftCommands(name, listIn, new Set(replacing))
        const at = cur.findIndex((c) => replacing.includes(c.id)), rest = cur.filter((c) => !replacing.includes(c.id))
        const index = at < 0 ? rest.length : cur.slice(0, at).filter((c) => !replacing.includes(c.id)).length
        persist([...rest.slice(0, index), ...next, ...rest.slice(index)])
      },
      remove: (ids) => persist(saved().filter((c) => !ids.includes(c.id))),
      run: (ids) => ids.forEach(start),
      stop: (ids) => ids.forEach(end),
    }
    const drop = (ids: readonly string[]) => {
      for (const id of ids) { this.terminals.forget(terminalOf(dir, id)); runs.delete(id) }
      this.changed(dir, list())
    }
    this.folders.set(dir, { main, commands, drop })
    return commands
  }

  stopInside(root: string) {
    for (const [dir, folder] of this.folders) if (isInside(root, dir)) folder.drop(folder.commands.list().map((c) => c.id))
  }
}

function draftCommands(name: string, processes: readonly CommandProcess[], replacing: ReadonlySet<string>): SpaceCommand[] {
  const title = name.trim()
  if (!title) throw new Error("Enter a name.")
  if (!processes.length) throw new Error("Add a process.")
  const grouped = processes.length > 1, names = new Set<string>()
  return processes.map((p) => {
    const command = p.command.trim(), own = grouped ? p.name.trim() : title
    if (!command) throw new Error("Enter a command for every process.")
    if (!own) throw new Error("Name every process.")
    if (names.has(own)) throw new Error(`Two processes are named ${own}.`)
    names.add(own)
    const id = p.id && replacing.has(p.id) ? p.id : crypto.randomUUID()
    return grouped ? { id, name: own, command, group: title } : { id, name: own, command }
  })
}
