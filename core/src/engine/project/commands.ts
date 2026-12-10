import type { CommandInfo, CommandProcess, CommandRun, SpaceCommand } from "@comet/protocol"
import type { Subprocess } from "bun"
import { projectDataPath, readJsonFile, writeJsonFile } from "../../platform/data-files"
import { spawn } from "../../platform/environment"
import { loginShell } from "../../platform/shell"
import { isRecord } from "../../platform/text"
import { isInside, mainCheckout } from "../git/worktrees"

const IDLE: CommandRun = { state: "idle" }
const commandsPath = (dir: string) => projectDataPath("commands", dir)
const isCommand = (v: unknown): v is SpaceCommand => isRecord(v) && ["id", "name", "command"].every((k) => typeof v[k] === "string")

export interface Commands {
  list(): CommandInfo[]; save(name: string, processes: readonly CommandProcess[], replacing: readonly string[]): void
  remove(ids: readonly string[]): void; run(ids: readonly string[]): void; stop(ids: readonly string[]): void; stopAll(): void
}

export class CommandsByFolder {
  private readonly folders = new Map<string, { readonly main: string; readonly commands: Commands; readonly sync: () => void }>()
  private readonly lists = new Map<string, SpaceCommand[]>()
  constructor(private readonly changed: (dir: string, commands: readonly CommandInfo[]) => void) {}

  of(dir: string): Commands {
    const existing = this.folders.get(dir)
    if (existing) return existing.commands
    const main = mainCheckout(dir)
    if (!this.lists.has(main)) { const raw = readJsonFile(commandsPath(main)); this.lists.set(main, Array.isArray(raw) ? raw.filter(isCommand) : []) }
    const runs = new Map<string, CommandRun>(), processes = new Map<string, Subprocess>()
    const saved = () => this.lists.get(main) ?? []
    const list = (): CommandInfo[] => saved().map((c) => ({ ...c, run: runs.get(c.id) ?? IDLE }))
    const setRun = (id: string, run: CommandRun) => { runs.set(id, run); this.changed(dir, list()) }
    const end = (id: string) => { const c = processes.get(id); if (!c) return; processes.delete(id); try { process.kill(-c.pid, "SIGTERM") } catch {}; setRun(id, IDLE) }
    const start = (id: string) => {
      const command = saved().find((c) => c.id === id)
      if (!command || processes.has(id)) return
      let child: Subprocess
      try { child = spawn(loginShell(command.command), { cwd: dir, env: { COMET_SPACE_ROOT: dir }, stdout: "ignore", stderr: "ignore", detached: true }) } catch { return setRun(id, { state: "failed", code: 127 }) }
      processes.set(id, child); setRun(id, { state: "running" })
      void child.exited.then(() => {
        if (processes.get(id) !== child) return
        processes.delete(id)
        const code = child.exitCode ?? (child.signalCode ? 1 : 0)
        setRun(id, code === 0 ? { state: "exited" } : { state: "failed", code })
      })
    }
    const persist = (next: SpaceCommand[]) => { this.lists.set(main, next); writeJsonFile(commandsPath(main), next); for (const e of this.folders.values()) if (e.main === main) e.sync() }
    const commands: Commands = {
      list,
      save: (name, listIn, replacing) => {
        const cur = saved(), next = draftCommands(name, listIn, new Set(replacing))
        const at = cur.findIndex((c) => replacing.includes(c.id)), rest = cur.filter((c) => !replacing.includes(c.id))
        const index = at < 0 ? rest.length : cur.slice(0, at).filter((c) => !replacing.includes(c.id)).length
        persist([...rest.slice(0, index), ...next, ...rest.slice(index)])
      },
      remove: (ids) => persist(saved().filter((c) => !ids.includes(c.id))),
      run: (ids) => ids.forEach(start),
      stop: (ids) => ids.forEach(end),
      stopAll: () => [...processes.keys()].forEach(end),
    }
    const sync = () => { const kept = new Set(saved().map((c) => c.id)); for (const id of [...runs.keys()]) if (!kept.has(id)) { end(id); runs.delete(id) }; this.changed(dir, list()) }
    this.folders.set(dir, { main, commands, sync })
    return commands
  }

  stopInside(root: string) { for (const [dir, entry] of this.folders) if (isInside(root, dir)) entry.commands.stopAll() }
  stopAll() { for (const entry of this.folders.values()) entry.commands.stopAll() }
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
