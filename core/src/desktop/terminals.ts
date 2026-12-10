import { encodePtyOutput } from "@comet/protocol"
import type { Handlers, Send } from "../platform/handlers"
import { Terminals } from "../engine/terminal/terminals"
import type { Store } from "./store"

/** The shells in the tabs' panels. A shell lives as long as a tab lists its terminal. */
export class WindowTerminals {
  private readonly terminals: Terminals

  readonly handlers: Handlers<"terminal.open" | "terminal.resize"> = {
    "terminal.open": ({ id, cols, rows }) => {
      const tab = this.store.saved.tabs.find((found) => found.terminals.some((terminal) => terminal.id === id))
      if (!tab) throw new Error("Comet could not find the tab this terminal belongs to.")
      this.terminals.open(id, tab.project, cols, rows)
    },
    "terminal.resize": ({ id, cols, rows }) => this.terminals.resize(id, cols, rows),
  }

  constructor(
    private readonly store: Store,
    broadcast: Send,
    broadcastBinary?: (data: Uint8Array) => void,
  ) {
    this.terminals = new Terminals({
      output: (id, data) => broadcastBinary?.(encodePtyOutput(id, data)),
      exit: (id, exit) => broadcast({ type: "terminal.exit", id, ...exit }),
    })
  }

  inputBytes(id: string, data: Uint8Array | string) {
    this.terminals.input(id, data)
  }

  taken(id: string, bytes: number) {
    this.terminals.taken(id, bytes)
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
