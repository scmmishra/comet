import { Queue } from "./queue"
import { Sessions, type SessionHooks } from "./sessions"
import { Store, type StoreHooks } from "./store"
import { Tabs, type TabHooks } from "./tabs"
import { WindowTerminals } from "./terminals"
import { Threads } from "./threads"
import { Transcripts } from "./transcripts"
import { Turns } from "./turns"

type WindowHooks = StoreHooks & SessionHooks & TabHooks

export type Window = ReturnType<typeof openWindow>

/** The window: its tabs, the thread and the terminals of each, and the messages about them. */
export function openWindow(hooks: WindowHooks) {
  const store = new Store(hooks)
  const turns = new Turns(store, hooks.broadcast)
  const transcripts = new Transcripts(store, hooks.agents, turns, hooks.broadcast)
  const sessions = new Sessions(store, new Queue(store), turns, transcripts, hooks)
  const threads = new Threads(store, sessions, turns, transcripts, hooks)
  const terminals = new WindowTerminals(store, hooks.broadcast)
  const tabs = new Tabs(store, sessions, turns, transcripts, terminals, hooks)
  return {
    store,
    sessions,
    threads,
    tabs,
    handlers: { ...tabs.handlers, ...sessions.handlers, ...threads.handlers, ...turns.handlers, ...terminals.handlers },
    stop() {
      sessions.closeAll()
      terminals.closeAll()
      store.flush()
    },
  }
}
