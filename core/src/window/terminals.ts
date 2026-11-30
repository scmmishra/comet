import type { Handlers, Send } from "../handlers"
import { Terminals } from "../terminals"
import type { Store } from "./store"

/** The shells in the tabs' panels. A shell lives as long as a tab lists its terminal. */
export class WindowTerminals {
  private readonly terminals: Terminals

  readonly handlers: Handlers<"terminal.open" | "terminal.input" | "terminal.resize"> = {
    "terminal.open": ({ id, cols, rows }) => {
      const tab = this.store.saved.tabs.find((found) => found.terminals.some((terminal) => terminal.id === id))
      if (!tab) throw new Error("Comet could not find the tab this terminal belongs to.")
      this.terminals.open(id, tab.project, cols, rows)
    },
    "terminal.input": ({ id, data }) => this.terminals.input(id, data),
    "terminal.resize": ({ id, cols, rows }) => this.terminals.resize(id, cols, rows),
  }

  constructor(
    private readonly store: Store,
    broadcast: Send,
  ) {
    this.terminals = new Terminals({
      output: (id, data) => broadcast({ type: "terminal.output", id, data }),
      exit: (id, code) => broadcast({ type: "terminal.exit", id, code }),
    })
  }

  /** Ends the shells no tab lists any more. */
  retain() {
    this.terminals.retain(new Set(this.store.saved.tabs.flatMap((tab) => tab.terminals.map((terminal) => terminal.id))))
  }

  closeAll() {
    this.terminals.closeAll()
  }
}
