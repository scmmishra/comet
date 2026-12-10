import { DEFAULT_AGENT, type AgentId, type ContextReading, type PaneWidths, type PluginLayout, type QueuedMessage, type TabInfo } from "@comet/protocol"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { instanceHome, writeJsonFile, writeJsonFileAsync } from "../platform/data-files"

/** A message in a thread's queue, as the core keeps it. */
export interface WaitingMessage extends QueuedMessage {
  /** Set on a message for a thread that starts in a new worktree, until the worktree is made. Until then it goes out nowhere else. */
  readonly newWorktree?: boolean
}

/** What a thread handed to another agent continues. */
export interface Handoff {
  /** The thread before: an immutable Comet `threadId` (or legacy `threadRef` if unmigrated). */
  readonly from: string
  /** The model the thread before ran on, when Comet knows it. */
  readonly fromModel?: string
  /** The model the thread went to, set once its first turn there named its session. */
  readonly toModel?: string
  /** A rewind that waited in the thread before. Its transcript still holds the rewound messages, which the handoff leaves out. */
  readonly rewind?: { readonly at: string; readonly from: string }
}

/** In-memory view of a tab's thread projected from `LoopStore` (`comet.db`). Never serialized into `window.json`. */
export interface TabThread {
  /** Immutable Comet thread ID in `comet.db`. Absent for a blank tab with no thread yet. */
  readonly id?: string
  /** Public session ID shown to the app (`nativeSessionId`, or `id` while a mirror fork/rewind waits for its next turn). */
  readonly sessionId?: string
  /** The agent the thread runs on, once bound. Absent before the first turn on a new or pending-handoff thread. */
  readonly agent?: AgentId
  /** Checkpoint commits, after T3 Code: thread baseline and last turn's start/end SHAs. */
  readonly threadStart?: string
  readonly turnFrom?: string
  readonly turnTo?: string
  /** The last context reading. A restored session is not live until its next message, so it cannot be asked. */
  readonly context?: ContextReading
  /** The branch the thread last ran on, so the tab can say when the checkout moved off it. */
  readonly branch?: string
  /** The key a plugin opened the thread under, such as a conversation's id. */
  readonly key?: string
  /**
   * A rewind waiting for the thread's next turn. The session resumes at `at`, the last message it keeps.
   * The transcript still holds `from`, the message the user rewound to, and what follows it, so the
   * thread hides them until that turn has run.
   */
  readonly rewind?: { readonly at: string; readonly from: string }
  /**
   * The message whose turn moved the thread into the checkout its tab works in now. The turns up to it ran in
   * another folder, so the thread cannot rewind to it or before it.
   */
  readonly movedAt?: string
  /** What this thread continues when handed over from another agent. */
  readonly handoff?: Handoff
}

/** A closed tab as persisted in `window.json` (UI chrome + pointer to `comet.db`). */
export interface ClosedTab {
  readonly tab: TabInfo
  readonly index: number
  readonly threadId?: string
  readonly layout?: PluginLayout
}

/** Per-instance window chrome persisted in `window.json`. All thread state lives in `comet.db` (`LoopStore`). */
export interface WindowState {
  readonly tabs: readonly TabInfo[]
  readonly active?: string
  /** Open `tabId` -> immutable Comet `threadId` in `comet.db`. Absent for blank unstarted tabs. */
  readonly tabThreads: Readonly<Record<string, string>>
  /** Most recent first. */
  readonly recent: readonly string[]
  /** Each tab's plugin layout. A tab with none shows no plugin views but cards. */
  readonly layouts: Readonly<Record<string, PluginLayout>>
  /** Tabs closed lately, newest last, with what reopening one needs. */
  readonly closed: readonly ClosedTab[]
  /** The widths the user dragged the panes to. */
  readonly widths: PaneWidths
}

/** What names a plugin's thread among every project's: its project and its key. Two projects' plugins can use the same key. */
export const keyedId = (project: string, key: string) => `${project}\n${key}`

export const keyedProject = (id: string) => id.slice(0, id.indexOf("\n"))

/** What names a thread among every agent's in transient maps. Two agents may give their sessions the same id. */
export const threadRef = (agent: AgentId, sessionId: string) => `${agent}\n${sessionId}`

/** The session id in what `threadRef` made. */
export const refSession = (ref: string) => ref.slice(ref.indexOf("\n") + 1)

/** The agent in what `threadRef` made. */
export const refAgent = (ref: string) => ref.slice(0, ref.indexOf("\n")) as AgentId

/** A handoff a thread takes again once its session on the new agent is gone. It goes to the model its tab names then. */
export const handOffAgain = ({ toModel: _, ...handoff }: Handoff): Handoff => handoff

/** Per-instance prefix so `dev` (`COMET_INSTANCE=native`) and installed Comet tab queues never collide in shared `comet.db`. */
export const instanceQueuePrefix = () => (process.env.COMET_INSTANCE ? `${process.env.COMET_INSTANCE}:` : "")

export const tabQueueOwner = (tabId: string) => `tab:${instanceQueuePrefix()}${tabId}`
export const closedQueueOwner = (tabId: string) => `closed:${instanceQueuePrefix()}${tabId}`
export const keyedQueueOwner = (project: string, key: string) => `key:${project}\n${key}`

/** The file this Comet's window is saved in. */
export const windowStatePath = () => join(instanceHome(), "window.json")

export const emptyWindowState = (): WindowState => ({
  tabs: [],
  tabThreads: {},
  recent: [],
  layouts: {},
  closed: [],
  widths: {},
})

/** Loads slim `window.json` chrome. A missing or broken file gives an empty window, and incomplete tabs are dropped. */
export function loadWindowState(path: string): WindowState {
  let saved: Partial<WindowState>
  try {
    saved = JSON.parse(readFileSync(path, "utf8")) as Partial<WindowState>
  } catch {
    return emptyWindowState()
  }
  const tabThreads =
    typeof saved.tabThreads === "object" && saved.tabThreads
      ? Object.fromEntries(
          Object.entries(saved.tabThreads).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0),
        )
      : {}
  return {
    tabs: Array.isArray(saved.tabs) ? saved.tabs.filter(isTab).map(withAgent) : [],
    ...(typeof saved.active === "string" ? { active: saved.active } : {}),
    tabThreads,
    recent: Array.isArray(saved.recent) ? saved.recent.filter((dir) => typeof dir === "string") : [],
    layouts: typeof saved.layouts === "object" && saved.layouts ? saved.layouts : {},
    closed: Array.isArray(saved.closed)
      ? saved.closed
          .filter((entry): entry is ClosedTab => isTab(entry?.tab) && Number.isInteger(entry.index))
          .map((entry) => ({
            tab: withAgent(entry.tab),
            index: entry.index,
            ...(typeof entry.threadId === "string" && entry.threadId ? { threadId: entry.threadId } : {}),
            ...(entry.layout ? { layout: entry.layout } : {}),
          }))
      : [],
    widths: paneWidths(saved.widths),
  }
}

export function saveWindowState(path: string, state: WindowState) {
  writeJsonFile(path, state)
}

export function saveWindowStateAsync(path: string, state: WindowState): Promise<void> {
  return writeJsonFileAsync(path, state)
}

/** A tab saved before Comet ran more than one agent names none, and ran Claude Code. */
export const withAgent = (tab: TabInfo): TabInfo => (tab.agent ? tab : { ...tab, agent: DEFAULT_AGENT })

/** The pane widths in `value` that are a positive number of points. The app clamps them to the window when it draws them. */
export function paneWidths(value: unknown): PaneWidths {
  const widths = (typeof value === "object" && value ? value : {}) as Record<string, unknown>
  const width = (key: keyof PaneWidths) => {
    const points = widths[key]
    return typeof points === "number" && Number.isFinite(points) && points > 0 ? { [key]: points } : {}
  }
  return { ...width("sidebar"), ...width("session") }
}

export function isTab(value: unknown): value is TabInfo {
  const tab = value as Partial<TabInfo> | null
  return (
    typeof tab?.id === "string" &&
    typeof tab.title === "string" &&
    typeof tab.project === "string" &&
    Array.isArray(tab.terminals) &&
    typeof tab.model === "string" &&
    typeof tab.permissionMode === "string"
  )
}
