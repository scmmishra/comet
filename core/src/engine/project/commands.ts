import type { CommandInfo, CommandProcess, CommandRun, SpaceCommand } from "@comet/protocol"
import type { Subprocess } from "bun"
import { projectDataPath, readJsonFile, writeJsonFile } from "../../platform/data-files"
import { errorMessage } from "../../platform/errors"
import { loginShell } from "../../platform/shell"
import { isRecord } from "../../platform/text"
import { isInside, mainCheckout } from "../git/worktrees"
import { spawnPty } from "../terminal/pty"
import { TerminalOutput } from "../terminal/terminal-output"

const IDLE: CommandRun = { state: "idle" }
const START_SIZE = { cols: 120, rows: 30 }
const KEPT_BYTES = 1024 * 1024
const RESET = "\x1bc"
// Leaves a full-screen program's screen and mouse modes, so the last line shows.
const LEFT_ON = "\x1b[?1049l\x1b[?1000;1002;1003l\x1b[0m"
const encoder = new TextEncoder()
const commandsPath = (dir: string) => projectDataPath("commands", dir)
const isCommand = (v: unknown): v is SpaceCommand => isRecord(v) && ["id", "name", "command"].every((k) => typeof v[k] === "string")
const terminalOf = (dir: string, id: string) => `command-${Bun.hash(`${dir}\0${id}`).toString(36)}`
const lastLine = (text: string) => encoder.encode(`${LEFT_ON}\r\n\x1b[2m[${text}]\x1b[0m\r\n\x1b[?25l`)

interface Screen {
  readonly dir: string; readonly command: string; readonly output: TerminalOutput
  size: { cols: number; rows: number }; kept: Uint8Array[]; bytes: number; watched: boolean; process?: Subprocess
}
interface Run { readonly child: Subprocess; stopped: boolean }

export interface Commands {
  list(): CommandInfo[]; save(name: string, processes: readonly CommandProcess[], replacing: readonly string[]): void
  remove(ids: readonly string[]): void; run(ids: readonly string[]): void; stop(ids: readonly string[]): void; stopAll(): void
}

export interface CommandEvents { changed(dir: string, commands: readonly CommandInfo[]): void; output(terminal: string, data: Uint8Array): void }

export class CommandsByFolder {
  private readonly folders = new Map<string, { readonly main: string; readonly commands: Commands; readonly sync: () => void }>()
  private readonly lists = new Map<string, SpaceCommand[]>()
  private readonly screens = new Map<string, Screen>()
  constructor(private readonly events: CommandEvents) {}

  of(dir: string): Commands {
    const existing = this.folders.get(dir)
    if (existing) return existing.commands
    const main = mainCheckout(dir)
    if (!this.lists.has(main)) { const raw = readJsonFile(commandsPath(main)); this.lists.set(main, Array.isArray(raw) ? raw.filter(isCommand) : []) }
    const runs = new Map<string, CommandRun>(), processes = new Map<string, Run>()
    const saved = () => this.lists.get(main) ?? []
    const list = (): CommandInfo[] => saved().map((c) => ({ ...c, run: runs.get(c.id) ?? IDLE, terminal: terminalOf(dir, c.id) }))
    const setRun = (id: string, run: CommandRun) => { runs.set(id, run); this.events.changed(dir, list()) }
    const end = (id: string) => {
      const run = processes.get(id)
      if (!run) return
      processes.delete(id); run.stopped = true
      try { process.kill(-run.child.pid, "SIGTERM") } catch { run.child.kill() }
      setRun(id, IDLE)
    }
    const start = (id: string) => {
      const command = saved().find((c) => c.id === id)
      if (!command || processes.has(id)) return
      const screen = this.screen(dir, id)
      screen.kept = []; screen.bytes = 0
      if (screen.watched) screen.output.push(encoder.encode(RESET))
      let run: Run
      try {
        const child = spawnPty(loginShell(command.command), {
          cwd: dir, ...screen.size, env: { COMET_SPACE_ROOT: dir },
          data: (bytes) => { if (screen.process === child) this.write(screen, bytes) },
          exit: ({ code, killed }) => {
            const shown = killed ? 1 : code
            if (screen.process === child) { this.write(screen, lastLine(run.stopped ? "Stopped" : `Process exited with code ${shown}`)); screen.output.end(); screen.process = undefined }
            if (processes.get(id) !== run) return
            processes.delete(id)
            setRun(id, shown === 0 ? { state: "exited" } : { state: "failed", code: shown })
          },
        })
        run = { child, stopped: false }
      } catch (error) {
        this.write(screen, lastLine(`Comet could not start the command: ${errorMessage(error)}`))
        return setRun(id, { state: "failed", code: 127 })
      }
      screen.process = run.child
      processes.set(id, run); setRun(id, { state: "running" })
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
    const sync = () => {
      const kept = new Set(saved().map((c) => c.id))
      for (const id of [...runs.keys()]) if (!kept.has(id)) { end(id); runs.delete(id) }
      for (const [terminal, screen] of this.screens) if (screen.dir === dir && !kept.has(screen.command)) this.screens.delete(terminal)
      this.events.changed(dir, list())
    }
    this.folders.set(dir, { main, commands, sync })
    return commands
  }

  // A view that opens a command's terminal sees what the command printed so far, then the rest as it comes.
  attach(dir: string, terminal: string, cols: number, rows: number) {
    const command = this.of(dir).list().find((c) => c.terminal === terminal)
    if (!command) return
    const screen = this.screen(dir, command.id)
    this.resize(terminal, cols, rows)
    // The gathered output is already among the kept bytes, so it must not reach the new view twice.
    screen.output.drop()
    screen.watched = true
    if (screen.kept.length) this.events.output(terminal, Buffer.concat(screen.kept))
  }

  // The app keeps a screen for a terminal only while a tab lists it, so output for any other only costs it work.
  watching(terminals: ReadonlySet<string>) {
    for (const [terminal, screen] of this.screens) if (screen.watched && !terminals.has(terminal)) { screen.watched = false; screen.output.drop() }
  }

  owns(terminal: string) { return this.screens.has(terminal) }
  input(terminal: string, data: string | Uint8Array) { const pty = this.screens.get(terminal)?.process?.terminal; if (pty && !pty.closed) pty.write(data) }
  resize(terminal: string, cols: number, rows: number) {
    const screen = this.screens.get(terminal)
    if (!screen || cols <= 0 || rows <= 0) return
    screen.size = { cols, rows }
    const pty = screen.process?.terminal
    if (pty && !pty.closed) pty.resize(cols, rows)
  }

  stopInside(root: string) {
    for (const [dir, entry] of this.folders) if (isInside(root, dir)) entry.commands.stopAll()
    for (const [terminal, screen] of this.screens) if (isInside(root, screen.dir)) this.screens.delete(terminal)
  }
  stopAll() { for (const entry of this.folders.values()) entry.commands.stopAll() }

  private screen(dir: string, command: string): Screen {
    const terminal = terminalOf(dir, command), existing = this.screens.get(terminal)
    if (existing) return existing
    const screen: Screen = { dir, command, output: new TerminalOutput((data) => this.events.output(terminal, data)), size: START_SIZE, kept: [], bytes: 0, watched: false }
    this.screens.set(terminal, screen)
    return screen
  }

  private write(screen: Screen, bytes: Uint8Array) {
    screen.kept.push(bytes); screen.bytes += bytes.byteLength
    while (screen.bytes > KEPT_BYTES && screen.kept.length > 1) screen.bytes -= screen.kept.shift()!.byteLength
    if (screen.watched) screen.output.push(bytes)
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
