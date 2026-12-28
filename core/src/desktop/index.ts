import { encodePtyReplay } from "@comet/protocol"
import { isBeingRemoved } from "../engine/git/worktrees"
import { cannotOpen } from "../engine/project/project-path"
import { readHost } from "../engine/terminal/vt"
import type { Terminals } from "../engine/terminal/terminals"
import type { Handlers, Send } from "../platform/handlers"
import { Sessions, type SessionHooks } from "./sessions"
import { Store, type StoreHooks } from "./store"
import { Tabs, type TabHooks } from "./tabs"
import { Threads } from "./threads"
import { Transcripts } from "./transcripts"
import { Turns } from "./turns"

// binaryFor sends binary frames to the one client behind a reply, so a terminal it opens replays only to it.
type DesktopHooks = StoreHooks & SessionHooks & TabHooks & {
  readonly terminals: Terminals
  readonly binaryFor?: (reply: Send) => ((frame: Uint8Array) => void) | undefined
  readonly readsSnapshots?: (reply: Send) => boolean
  readonly terminalOpened?: (reply: Send, id: string) => void
}
export type Desktop = ReturnType<typeof openDesktop>

export function openDesktop(hooks: DesktopHooks) {
  const { loopStore, broadcast, terminals: pty } = hooks
  let sessions!: Sessions
  const store = new Store({ ...hooks, projectsLeft: (projects) => { for (const project of projects) sessions.releaseProjectIfUnused(project) } })
  const turns = new Turns(store, broadcast, (tabId) => sessions.movingTo(tabId)), transcripts = new Transcripts(store, hooks.agents, turns, broadcast)
  sessions = new Sessions(store, turns, transcripts, { ...hooks, reload: (tabId) => tabs.reload(tabId, broadcast) })
  const terminalHandlers: Handlers<"terminal.open" | "terminal.resize" | "terminal.host" | "terminal.clear" | "terminal.read"> = {
    "terminal.open": ({ id, cols, rows }, reply) => {
      const tab = store.saved.tabs.find((t) => t.terminals.some((term) => term.id === id))
      if (!tab) throw new Error("Comet could not find the tab this terminal belongs to.")
      if (isBeingRemoved(tab.project)) throw cannotOpen(tab.project)
      const binary = hooks.binaryFor?.(reply)
      const replay = binary && { snapshots: hooks.readsSnapshots?.(reply) ?? false, send: (data: Uint8Array) => binary(encodePtyReplay(id, data)) }
      hooks.terminalOpened?.(reply, id)
      if (tab.terminals.find((term) => term.id === id)?.command) pty.attach(id, cols, rows, replay)
      else pty.open(id, tab.project, cols, rows, replay)
    },
    "terminal.resize": ({ id, cols, rows }) => pty.resize(id, cols, rows),
    "terminal.host": ({ type: _, ...host }) => pty.setHost(readHost(host)),
    "terminal.clear": ({ id }) => pty.clear(id),
    "terminal.read": ({ id, rev }, reply) => reply({ type: "terminal.screen", id, ...pty.read(id, rev) }),
  }
  const retain = (leaving?: string) => pty.retain(new Set(store.saved.tabs.filter((t) => t.id !== leaving).flatMap((t) => t.terminals.map((term) => term.id))))
  const terminals = { handlers: terminalHandlers, inputBytes: (id: string, data: Uint8Array | string) => pty.input(id, data), taken: (id: string, bytes: number) => pty.taken(id, bytes) }
  const tabs = new Tabs(store, sessions, transcripts, retain, hooks)
  const threads = new Threads(store, sessions, turns, transcripts, tabs, hooks)
  return {
    store, loopStore, sessions, threads, tabs, terminals, turns,
    handlers: { ...tabs.handlers, ...sessions.handlers, ...threads.handlers, ...turns.handlers, ...terminalHandlers },
    stop() { turns.stop(); tabs.close(); sessions.closeAll(); pty.retain(new Set()); store.flush() },
  }
}
