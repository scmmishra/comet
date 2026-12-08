import { setupCommand } from "../commands"
import type { Handlers, Send } from "../handlers"
import { Terminals, type Run } from "../terminals"
import type { Store } from "./store"

/** A setup command waiting for the app to open its terminal, and the folder it runs in. */
interface Setup extends Run {
  readonly name: string
  readonly dir: string
}

/** The shells in the tabs' panels. A shell lives as long as a tab lists its terminal. */
export class WindowTerminals {
  private readonly terminals: Terminals
  /** Setup commands by terminal id, until the app opens the terminal. */
  private readonly setups = new Map<string, Setup>()
  /** The names of the setup commands that run, by terminal id, so their end can say when one failed. */
  private readonly running = new Map<string, string>()

  readonly handlers: Handlers<"terminal.open" | "terminal.input" | "terminal.taken" | "terminal.resize"> = {
    "terminal.open": ({ id, cols, rows }) => {
      const tab = this.store.saved.tabs.find((found) => found.terminals.some((terminal) => terminal.id === id))
      if (!tab) throw new Error("Comet could not find the tab this terminal belongs to.")
      const setup = this.setups.get(id)
      // Opened again, such as after its command ended, the terminal is a plain shell.
      this.setups.delete(id)
      if (setup) this.running.set(id, setup.name)
      this.terminals.open(id, setup?.dir ?? tab.project, cols, rows, setup)
    },
    "terminal.input": ({ id, data }) => this.terminals.input(id, data),
    "terminal.taken": ({ id, bytes }) => this.terminals.taken(id, bytes),
    "terminal.resize": ({ id, cols, rows }) => this.terminals.resize(id, cols, rows),
  }

  constructor(
    private readonly store: Store,
    private readonly broadcast: Send,
  ) {
    this.terminals = new Terminals({
      output: (id, data) => broadcast({ type: "terminal.output", id, data }),
      exit: (id, exit) => {
        const setup = this.running.get(id)
        this.running.delete(id)
        // A signal ends it when the user stops it or closes its tab, which needs no word.
        if (setup && exit.code !== 0 && !exit.killed) {
          broadcast({ type: "error", message: `The setup command ${setup} failed in the new worktree`, detail: `It exited with code ${exit.code}. Its output is in the tab’s ${setup} terminal.` })
        }
        broadcast({ type: "terminal.exit", id, ...exit })
      },
    })
  }

  /**
   * Gives a tab whose thread moved into the new worktree `dir` a terminal that runs the setup command of `from`, the
   * folder the worktree was made from. The app adds the terminal, and the command starts when the app opens it, so
   * none of its output is lost. Like T3 Code, it passes the worktree and the folder it came from.
   */
  setUp(tabId: string, from: string, dir: string) {
    const command = setupCommand(from)
    if (!command) return
    const terminal = { id: crypto.randomUUID(), title: command.name }
    this.setups.set(terminal.id, { name: command.name, command: command.command, dir, env: { COMET_SPACE_ROOT: dir, COMET_PROJECT_ROOT: from } })
    this.broadcast({ type: "worktree.setup", tabId, terminal })
  }

  /** Ends the shells no tab lists any more, and those of the tab `leaving`. */
  retain(leaving?: string) {
    const staying = this.store.saved.tabs.filter((tab) => tab.id !== leaving)
    this.terminals.retain(new Set(staying.flatMap((tab) => tab.terminals.map((terminal) => terminal.id))))
  }

  closeAll() {
    this.terminals.closeAll()
  }
}
