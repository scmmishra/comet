import type { Subprocess } from "bun"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { constants } from "node:os"
import { spawn } from "./environment"
import { loginShell } from "./shell"
import { shellTty, TerminalFlow } from "./terminal-flow"
import { TerminalOutput } from "./terminal-output"

interface Running {
  readonly process: Subprocess
  readonly output: TerminalOutput
  readonly flow: TerminalFlow
}

/** How a shell ended, as `terminal.exit` says it. */
export interface Exit {
  readonly code: number
  readonly killed: boolean
}

function exitOf({ exitCode, signalCode }: Subprocess): Exit {
  if (exitCode !== null) return { code: exitCode, killed: false }
  return { code: 128 + (typeof signalCode === "string" ? constants.signals[signalCode] : (signalCode ?? 0)), killed: true }
}

/**
 * The locale of the user's region, as Terminal.app gives its shells, when nothing sets one. Without one, programs take
 * text for ASCII. A region macOS has no locale for, such as English in Finland, gets UTF-8 alone.
 */
export function locale(env: NodeJS.ProcessEnv, region: () => string = userRegion): Record<string, string> {
  if (env.LANG || env.LC_ALL || env.LC_CTYPE) return {}
  // Such as zh-Hans_CN, or en_US@rg=gbzzzz.
  const [, language, country] = /^([a-z]+)(?:-\w+)?_([A-Z]+)/.exec(region()) ?? []
  const name = `${language}_${country}.UTF-8`
  return existsSync(`/usr/share/locale/${name}`) ? { LANG: name } : { LC_CTYPE: "UTF-8" }
}

let region: string | undefined
/** The region in System Settings. Bun's Intl reads it from the locale that is missing here. */
const userRegion = () => (region ??= spawnSync("/usr/bin/defaults", ["read", "-g", "AppleLocale"], { encoding: "utf8" }).stdout ?? "")

/** A command line a terminal runs in place of an interactive shell, and what it adds to the environment. */
export interface Run {
  readonly command: string
  readonly env: Record<string, string>
}

/** Shell sessions, each on its own PTY under an id the app chose. They live as long as the core. */
export class Terminals {
  private running = new Map<string, Running>()

  constructor(
    private readonly events: {
      output(id: string, data: string): void
      exit(id: string, exit: Exit): void
    },
  ) {}

  /**
   * Starts a terminal in `dir`, unless one runs under this id. The app opens each once, and keeps what it showed.
   * With `run`, the terminal runs that command line and ends with it.
   */
  open(id: string, dir: string, cols: number, rows: number, run?: Run) {
    if (this.running.has(id)) return
    const decoder = new TextDecoder()
    const output = new TerminalOutput((data) => this.events.output(id, data))
    const shell = spawn(loginShell(run?.command), {
      cwd: dir,
      env: { TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "Comet", ...locale(process.env), ...run?.env },
      terminal: {
        cols,
        rows,
        // `stream` keeps a character split across two reads whole.
        data: (_, bytes) => this.receive(id, decoder.decode(bytes, { stream: true })),
        // The PTY closes before Bun has the exit code.
        exit: () => void shell.exited.then(() => this.ended(id, entry)),
      },
    })
    const tty = shellTty(shell.pid, () => shell.terminal?.closed === false)
    const entry: Running = { process: shell, output, flow: new TerminalFlow(tty) }
    this.running.set(id, entry)
  }

  input(id: string, data: string) {
    this.pty(id)?.write(data)
  }

  /** The app took in this many bytes of a terminal's output. */
  taken(id: string, bytes: number) {
    this.running.get(id)?.flow.taken(bytes)
  }

  /** A hidden terminal measures 0 by 0, which a PTY cannot take. */
  resize(id: string, cols: number, rows: number) {
    if (cols > 0 && rows > 0) this.pty(id)?.resize(cols, rows)
  }

  retain(ids: ReadonlySet<string>) {
    for (const [id, entry] of [...this.running]) {
      if (ids.has(id)) continue
      this.running.delete(id)
      entry.output.drop()
      entry.process.terminal?.close()
      entry.process.kill()
    }
  }

  closeAll() {
    this.retain(new Set())
  }

  /** A terminal's PTY, unless it closed. Bun hears that its shell ended a little later. */
  private pty(id: string) {
    const pty = this.running.get(id)?.process.terminal
    return pty?.closed ? undefined : pty
  }

  private receive(id: string, data: string) {
    const entry = this.running.get(id)
    if (!entry || !data) return
    entry.flow.came(data)
    entry.output.push(data)
  }

  private ended(id: string, entry: Running) {
    if (this.running.get(id) === entry) {
      this.running.delete(id)
      entry.output.end()
    }
    this.events.exit(id, exitOf(entry.process))
  }
}
