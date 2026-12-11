import { encodePtyOutput } from "@comet/protocol"
import type { CommandsByFolder } from "../engine/project/commands"
import { Terminals } from "../engine/terminal/terminals"
import type { Handlers } from "../platform/handlers"
import { Sessions, type SessionHooks } from "./sessions"
import { Store, type StoreHooks } from "./store"
import { Tabs, type TabHooks } from "./tabs"
import { Threads } from "./threads"
import { Transcripts } from "./transcripts"
import { Turns } from "./turns"

type DesktopHooks = StoreHooks & SessionHooks & TabHooks & { readonly broadcastBinary?: (data: Uint8Array) => void; readonly commands?: CommandsByFolder }
export type Desktop = ReturnType<typeof openDesktop>

export function openDesktop(hooks: DesktopHooks) {
  const { loopStore, broadcast, broadcastBinary, commands } = hooks
  let sessions!: Sessions
  const store = new Store({ ...hooks, projectsLeft: (projects) => { for (const project of projects) sessions.releaseProjectIfUnused(project) } })
  const turns = new Turns(store, broadcast), transcripts = new Transcripts(store, hooks.agents, turns, broadcast)
  sessions = new Sessions(store, turns, transcripts, hooks)
  const threads = new Threads(store, sessions, turns, transcripts, hooks)
  const pty = new Terminals({ output: (id, data) => broadcastBinary?.(encodePtyOutput(id, data)), exit: (id, exit) => broadcast({ type: "terminal.exit", id, ...exit }) })
  const terminalHandlers: Handlers<"terminal.open" | "terminal.resize"> = {
    "terminal.open": ({ id, cols, rows }) => {
      const tab = store.saved.tabs.find((t) => t.terminals.some((term) => term.id === id))
      if (!tab) throw new Error("Comet could not find the tab this terminal belongs to.")
      if (tab.terminals.find((term) => term.id === id)?.command) commands?.attach(tab.project, id, cols, rows)
      else pty.open(id, tab.project, cols, rows)
    },
    "terminal.resize": ({ id, cols, rows }) => (commands?.owns(id) ? commands.resize(id, cols, rows) : pty.resize(id, cols, rows)),
  }
  const retain = (leaving?: string) => {
    const listed = new Set(store.saved.tabs.filter((t) => t.id !== leaving).flatMap((t) => t.terminals.map((term) => term.id)))
    pty.retain(listed)
    commands?.watching(listed)
  }
  const terminals = { handlers: terminalHandlers, inputBytes: (id: string, data: Uint8Array | string) => (commands?.owns(id) ? commands.input(id, data) : pty.input(id, data)), taken: (id: string, bytes: number) => pty.taken(id, bytes), retain, closeAll: () => pty.closeAll() }
  const tabs = new Tabs(store, sessions, turns, transcripts, retain, hooks)
  return {
    store, loopStore, sessions, threads, tabs, terminals,
    handlers: { ...tabs.handlers, ...sessions.handlers, ...threads.handlers, ...turns.handlers, ...terminalHandlers },
    stop() { turns.stop(); tabs.close(); sessions.closeAll(); terminals.closeAll(); store.flush() },
  }
}
