import type { Subprocess } from "bun"
import { constants } from "node:os"
import { spawn } from "./environment"
import { loginShell } from "./shell"
import { shellTty, TerminalFlow } from "./terminal-flow"
import { TerminalOutput } from "./terminal-output"
import { textEnd } from "./text"

/** Output kept per terminal, so a terminal the page draws again shows what it showed before. */
const MAX_BUFFER_CHARS = 256 * 1024

interface Running {
  readonly process: Subprocess
  readonly output: TerminalOutput
  readonly flow: TerminalFlow
  buffer: string
}

/** How a process ended, as shells say it: its exit code, or 128 and the number of the signal that ended it. */
function exitCode({ exitCode, signalCode }: Subprocess): number {
  if (exitCode !== null) return exitCode
  return 128 + (typeof signalCode === "string" ? constants.signals[signalCode] : (signalCode ?? 0))
}

/** Shell sessions, each on its own PTY under an id the app chose. They live as long as the core, not the page. */
export class Terminals {
  private running = new Map<string, Running>()

  constructor(
    private readonly events: {
      output(id: string, data: string): void
      exit(id: string, code: number): void
    },
  ) {}

  /** Starts a terminal in `dir`, or replays the output of one already running under this id. */
  open(id: string, dir: string, cols: number, rows: number) {
    const existing = this.running.get(id)
    if (existing) {
      this.resize(id, cols, rows)
      if (existing.buffer) this.events.output(id, existing.buffer)
      return
    }
    const decoder = new TextDecoder()
    const output = new TerminalOutput((data) => this.events.output(id, data))
    const shell = spawn(loginShell(), {
      cwd: dir,
      env: { TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "Comet" },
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
    const entry: Running = { process: shell, output, flow: new TerminalFlow(tty), buffer: "" }
    this.running.set(id, entry)
  }

  input(id: string, data: string) {
    this.running.get(id)?.process.terminal?.write(data)
  }

  /** The app took in this many bytes of a terminal's output. */
  taken(id: string, bytes: number) {
    this.running.get(id)?.flow.taken(bytes)
  }

  /** A hidden terminal measures 0 by 0, which a PTY cannot take. */
  resize(id: string, cols: number, rows: number) {
    if (cols > 0 && rows > 0) this.running.get(id)?.process.terminal?.resize(cols, rows)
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

  private receive(id: string, data: string) {
    const entry = this.running.get(id)
    if (!entry || !data) return
    entry.buffer = textEnd(entry.buffer + data, MAX_BUFFER_CHARS)
    entry.flow.came(data)
    entry.output.push(data)
  }

  private ended(id: string, entry: Running) {
    if (this.running.get(id) === entry) {
      this.running.delete(id)
      entry.output.end()
    }
    this.events.exit(id, exitCode(entry.process))
  }
}
