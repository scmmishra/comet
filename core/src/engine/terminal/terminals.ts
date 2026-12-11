import type { Subprocess } from "bun"
import { loginShell } from "../../platform/shell"
import { type Exit, spawnPty } from "./pty"
import { shellTty, TerminalFlow } from "./terminal-flow"
import { TerminalOutput } from "./terminal-output"

interface Running { readonly process: Subprocess; readonly output: TerminalOutput; readonly flow: TerminalFlow }

export class Terminals {
  private running = new Map<string, Running>()
  constructor(private readonly events: { output(id: string, data: Uint8Array): void; exit(id: string, exit: Exit): void }) {}

  open(id: string, dir: string, cols: number, rows: number) {
    if (this.running.has(id)) return
    const output = new TerminalOutput((data) => this.events.output(id, data))
    const shell = spawnPty(loginShell(), {
      cwd: dir, cols, rows,
      data: (bytes) => { const cur = this.running.get(id); if (!cur) return; cur.flow.came(bytes); cur.output.push(bytes) },
      exit: (exit) => { if (this.running.get(id) === entry) { this.running.delete(id); entry.output.end() } this.events.exit(id, exit) },
    })
    const entry: Running = { process: shell, output, flow: new TerminalFlow(shellTty(shell.pid, () => shell.terminal?.closed === false)) }
    this.running.set(id, entry)
  }

  input(id: string, data: string | Uint8Array) { this.pty(id)?.write(data) }
  taken(id: string, bytes: number) { this.running.get(id)?.flow.taken(bytes) }
  resize(id: string, cols: number, rows: number) { if (cols > 0 && rows > 0) this.pty(id)?.resize(cols, rows) }
  closeAll() { this.retain(new Set()) }
  retain(ids: ReadonlySet<string>) {
    for (const [id, entry] of [...this.running]) {
      if (!ids.has(id)) { this.running.delete(id); entry.output.drop(); entry.process.terminal?.close(); entry.process.kill() }
    }
  }
  private pty(id: string) { const pty = this.running.get(id)?.process.terminal; return pty?.closed ? undefined : pty }
}
