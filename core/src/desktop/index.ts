import { Queue } from "./queue"
import { Sessions, type SessionHooks } from "./sessions"
import { Store, type StoreHooks } from "./store"
import { Tabs, type TabHooks } from "./tabs"
import { WindowTerminals } from "./terminals"
import { Threads } from "./threads"
import { Transcripts } from "./transcripts"
import { Turns } from "./turns"

type DesktopHooks = StoreHooks &
  SessionHooks &
  TabHooks & {
    readonly broadcastBinary?: (data: Uint8Array) => void
  }

export type Desktop = ReturnType<typeof openDesktop>

/** The desktop window: its tabs, the thread and the terminals of each, and the messages about them. */
export function openDesktop(hooks: DesktopHooks) {
  const loopStore = hooks.loopStore
  const store = new Store(hooks)
  const queue = new Queue(store, loopStore)
  const turns = new Turns(store, hooks.broadcast, loopStore)
  const transcripts = new Transcripts(store, hooks.agents, turns, hooks.broadcast, loopStore)
  const sessions = new Sessions(store, queue, turns, transcripts, hooks, loopStore)
  const threads = new Threads(store, sessions, turns, transcripts, hooks, loopStore)
  const terminals = new WindowTerminals(store, hooks.broadcast, hooks.broadcastBinary)
  const tabs = new Tabs(store, sessions, turns, transcripts, terminals, hooks, loopStore, queue)
  return {
    store,
    loopStore,
    sessions,
    threads,
    tabs,
    terminals,
    handlers: { ...tabs.handlers, ...sessions.handlers, ...threads.handlers, ...turns.handlers, ...terminals.handlers },
    stop() {
      turns.stop()
      tabs.close()
      sessions.closeAll()
      terminals.closeAll()
      store.flush()
    },
  }
}
