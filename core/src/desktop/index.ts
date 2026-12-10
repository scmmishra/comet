import { LoopStore } from "../engine/store"
import { Queue } from "./queue"
import { Sessions, type SessionHooks } from "./sessions"
import { Store, type StoreHooks } from "./store"
import { Tabs, type TabHooks } from "./tabs"
import { WindowTerminals } from "./terminals"
import { Threads } from "./threads"
import { Transcripts } from "./transcripts"
import { Turns } from "./turns"

type WindowHooks = StoreHooks &
  SessionHooks &
  TabHooks & {
    readonly loopStore?: LoopStore
    readonly broadcastBinary?: (data: Uint8Array) => void
  }

export type Window = ReturnType<typeof openDesktop>
export type Desktop = Window

/** The desktop window: its tabs, the thread and the terminals of each, and the messages about them. */
export function openDesktop(hooks: WindowHooks) {
  const loopStore = hooks.loopStore ?? hooks.agents.store ?? new LoopStore(":memory:")
  const ownsLoopStore = !hooks.loopStore && !hooks.agents.store
  const store = new Store({ ...hooks, loopStore })
  const queue = new Queue(store, loopStore)
  const staleSpace = new Set<string>()
  const turns = new Turns(store, hooks.broadcast, loopStore)
  const transcripts = new Transcripts(store, hooks.agents, turns, hooks.broadcast, loopStore)
  const sessions = new Sessions(store, queue, turns, transcripts, hooks, loopStore, staleSpace)
  const threads = new Threads(store, sessions, turns, transcripts, hooks, loopStore)
  const terminals = new WindowTerminals(store, hooks.broadcast, hooks.broadcastBinary)
  const tabs = new Tabs(store, sessions, turns, transcripts, terminals, hooks, loopStore, queue, staleSpace)
  return {
    store,
    loopStore,
    sessions,
    threads,
    tabs,
    terminals,
    handlers: { ...tabs.handlers, ...sessions.handlers, ...threads.handlers, ...turns.handlers, ...terminals.handlers },
    stop() {
      tabs.close()
      sessions.closeAll()
      terminals.closeAll()
      store.flush()
      if (ownsLoopStore) loopStore.close()
    },
  }
}

export const openWindow = openDesktop
