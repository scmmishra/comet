import { DEFAULT_AGENT, type AgentId, type ChangedFile, type ContextReading, type ImageAttachment, type PaneWidths, type PluginLayout, type QueuedMessage, type TabInfo } from "@comet/protocol"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { instanceHome, writeJsonFile, writeJsonFileAsync } from "../platform/data-files"
import { BlobStore, type BlobRef } from "../engine/blobs"

/** A message in a thread's queue, as the core keeps it. */
export interface WaitingMessage extends QueuedMessage {
  /** Set on a message for a thread that starts in a new worktree, until the worktree is made. Until then it goes out nowhere else. */
  readonly newWorktree?: boolean
}

/** What the core keeps about a tab's thread. The app never sees it. */
export interface TabThread {
  /** The agent's session to resume. Absent until the tab's first message. */
  readonly sessionId?: string
  /** The agent the session runs on, set with it. A thread saved before Comet ran more than one agent has none, and runs on its tab's. */
  readonly agent?: AgentId
  /**
   * Checkpoint commits, after T3 Code. Each turn runs from the checkpoint the turn before it ended on,
   * so edits made between turns count toward the next one.
   * - `threadStart`: taken before the thread's first turn, for Review's thread changes.
   * - `turnFrom` and `turnTo`: where the last finished turn started and ended, for Review's last-turn
   *   changes. `turnTo` is where the next turn starts.
   */
  readonly threadStart?: string
  readonly turnFrom?: string
  readonly turnTo?: string
  /**
   * The files each turn changed, by the id of the message that started it. An agent's transcript does not
   * record them, so a restored thread reads its turns' summaries from here.
   */
  readonly turnChanges?: Readonly<Record<string, readonly ChangedFile[]>>
  /** When each turn in `turnChanges` ended, in milliseconds since the epoch, so a rewind in another tab can tell what changed since its message. */
  readonly turnEnded?: Readonly<Record<string, number>>
  /** The last context reading. A restored session is not live until its next message, so it cannot be asked. */
  readonly context?: ContextReading
  /** The branch the thread last ran on, so the tab can say when the checkout moved off it. */
  readonly branch?: string
  /** The key a plugin opened the thread under, such as a conversation's id. */
  readonly key?: string
  /** Messages waiting for the running turn to end, or for the thread's worktree to be made. They are saved, so a restart keeps them. */
  readonly queue?: readonly WaitingMessage[]
  /** Set when a stop, an error, a closed tab or a quit paused the queue, until the user resumes it. */
  readonly queueHeld?: boolean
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
  /**
   * Set when the tab handed its started thread to another agent, until the thread's first turn there names its
   * session. That turn's message carries a transcript of the thread before.
   */
  readonly handoff?: Handoff
}

/** What a thread handed to another agent continues. */
export interface Handoff {
  /** The thread before, on the agent it was handed from, as `threadRef` names it. */
  readonly from: string
  /** The model the thread before ran on, when Comet knows it. */
  readonly fromModel?: string
  /** The model the thread went to, set once its first turn there named its session. */
  readonly toModel?: string
  /** A rewind that waited in the thread before. Its transcript still holds the rewound messages, which the handoff leaves out. */
  readonly rewind?: TabThread["rewind"]
}

/** The window: its tabs in their order across projects, each tab's thread, and the folders tabs have opened. */
export interface WindowState {
  readonly tabs: readonly TabInfo[]
  readonly active?: string
  readonly threads: Readonly<Record<string, TabThread>>
  /** Most recent first. */
  readonly recent: readonly string[]
  /**
   * Threads a plugin opened under a key, while no tab shows them, by project and key: the thread a tab
   * switched away from, or the one a closed tab showed. Each keeps its session, queue and summaries, so
   * opening the key again brings back the thread as it was.
   */
  readonly keyed: Readonly<Record<string, TabThread>>
  /** Each tab's plugin layout. A tab with none shows no plugin views but cards. */
  readonly layouts: Readonly<Record<string, PluginLayout>>
  /** Tabs closed lately, newest last, with what reopening one needs. */
  readonly closed: readonly ClosedTab[]
  /**
   * Threads that moved into another checkout of their repo, by agent and thread id: the folder each runs in
   * now. An agent lists a thread under the folder it started in, so this says where to resume it.
   */
  readonly moved: Readonly<Record<string, string>>
  /**
   * The thread each fork was copied from, by agent and thread id, as `threadRef` names both. It belongs to the
   * thread, not its tab, so a stop or a rewind leaves it. A thread that starts over is a new one, with no source.
   */
  readonly forks: Readonly<Record<string, string>>
  /**
   * The thread each handed-off thread continues, by agent and thread id, as `threadRef` names both. Like `forks`,
   * it belongs to the thread, so a stop or a rewind leaves it.
   */
  readonly handoffs: Readonly<Record<string, Handoff>>
  /** The widths the user dragged the panes to. */
  readonly widths: PaneWidths
}

/** A closed tab: the tab, where it stood in the bar, and its thread and layout as they were. */
export interface ClosedTab {
  readonly tab: TabInfo
  readonly index: number
  readonly thread?: TabThread
  readonly layout?: PluginLayout
}

/** What names a plugin's thread among every project's in `keyed`: its project and its key. Two projects' plugins can use the same key. */
export const keyedId = (project: string, key: string) => `${project}\n${key}`

export const keyedProject = (id: string) => id.slice(0, id.indexOf("\n"))

/** What names a thread among every agent's. Two agents may give their sessions the same id. */
export const threadRef = (agent: AgentId, sessionId: string) => `${agent}\n${sessionId}`

/** The session id in what `threadRef` made. */
export const refSession = (ref: string) => ref.slice(ref.indexOf("\n") + 1)

/** The agent in what `threadRef` made. */
export const refAgent = (ref: string) => ref.slice(0, ref.indexOf("\n")) as AgentId

/** A handoff a thread takes again once its session on the new agent is gone. It goes to the model its tab names then. */
export const handOffAgain = ({ toModel: _, ...handoff }: Handoff): Handoff => handoff

/** What a thread keeps when it starts over: its plugin key and the messages that wait. */
export const startedOver = ({ key, queue, queueHeld }: TabThread): TabThread => ({ ...(key ? { key } : {}), ...(queue ? { queue, queueHeld } : {}) })

/** A thread with the messages that wait in it held, since the turn they waited for is over. */
const held = (thread: TabThread): TabThread => (thread.queue?.length ? { ...thread, queueHeld: true } : thread)

/** The checkpoint commits a thread still names, which Git must keep. */
export const checkpointsOf = (thread: TabThread): string[] => [thread.threadStart, thread.turnFrom, thread.turnTo].filter((commit) => commit !== undefined)

/** The file this Comet's window is saved in. */
export const windowStatePath = () => join(instanceHome(), "window.json")

/**
 * The saved window. A missing or broken file gives an empty window, and a tab that is not whole is dropped.
 * No turn outlives a quit, so what waited for one is held.
 */
export function loadWindowState(path: string, blobs: BlobStore = new BlobStore()): WindowState {
  let saved: Partial<WindowState>
  try {
    saved = JSON.parse(readFileSync(path, "utf8")) as Partial<WindowState>
  } catch {
    return { tabs: [], threads: {}, recent: [], keyed: {}, layouts: {}, closed: [], moved: {}, forks: {}, handoffs: {}, widths: {} }
  }
  return {
    tabs: Array.isArray(saved.tabs) ? saved.tabs.filter(isTab).map(withAgent) : [],
    ...(typeof saved.active === "string" ? { active: saved.active } : {}),
    threads: typeof saved.threads === "object" && saved.threads ? Object.fromEntries(Object.entries(saved.threads).map(([id, thread]) => [id, hydrateThreadQueue(held(upgradeThread(thread)), blobs)])) : {},
    recent: Array.isArray(saved.recent) ? saved.recent.filter((dir) => typeof dir === "string") : [],
    keyed: typeof saved.keyed === "object" && saved.keyed ? Object.fromEntries(Object.entries(saved.keyed).map(([id, thread]) => [id, hydrateThreadQueue(held(thread), blobs)])) : keyedFromSessions(saved as { keys?: unknown }),
    layouts: typeof saved.layouts === "object" && saved.layouts ? saved.layouts : {},
    closed: Array.isArray(saved.closed) ? saved.closed.filter((closed) => isTab(closed?.tab) && Number.isInteger(closed.index)).map((closed) => ({ ...closed, tab: withAgent(closed.tab), ...(closed.thread ? { thread: hydrateThreadQueue(held(closed.thread), blobs) } : {}) })) : [],
    moved: typeof saved.moved === "object" && saved.moved ? saved.moved : {},
    forks: typeof saved.forks === "object" && saved.forks ? saved.forks : {},
    handoffs: typeof saved.handoffs === "object" && saved.handoffs ? saved.handoffs : {},
    widths: paneWidths(saved.widths),
  }
}

export function saveWindowState(path: string, state: WindowState, blobs: BlobStore = new BlobStore()) {
  writeJsonFile(path, externalizeStateQueues(state, blobs))
}

export function saveWindowStateAsync(path: string, state: WindowState, blobs: BlobStore = new BlobStore()): Promise<void> {
  return writeJsonFileAsync(path, externalizeStateQueues(state, blobs))
}

interface SerializedWaitingMessage extends Omit<WaitingMessage, "images"> {
  readonly images?: readonly ImageAttachment[]
  readonly blobs?: readonly BlobRef[]
}

function externalizeThreadQueue(thread: TabThread, blobs: BlobStore): TabThread {
  if (!thread.queue?.some((message) => message.images?.length)) return thread
  const queue = thread.queue.map((message) => {
    if (!message.images?.length) return message
    const { images, ...rest } = message
    return { ...rest, blobs: blobs.externalize(images) } as unknown as WaitingMessage
  })
  return { ...thread, queue }
}

function hydrateThreadQueue(thread: TabThread, blobs: BlobStore): TabThread {
  if (!thread.queue?.some((message) => "blobs" in (message as SerializedWaitingMessage))) return thread
  const queue = thread.queue.map((message) => {
    const raw = message as SerializedWaitingMessage
    if (!raw.blobs?.length) {
      if (!("blobs" in raw)) return message
      const { blobs: _, ...rest } = raw
      return rest
    }
    const { blobs: refs, ...rest } = raw
    const images = blobs.hydrate(refs)
    return images.length ? { ...rest, images } : rest
  })
  return { ...thread, queue }
}

function externalizeStateQueues(state: WindowState, blobs: BlobStore): WindowState {
  const mapThreads = (record: Readonly<Record<string, TabThread>>) =>
    Object.fromEntries(Object.entries(record).map(([id, thread]) => [id, externalizeThreadQueue(thread, blobs)]))
  return {
    ...state,
    threads: mapThreads(state.threads),
    keyed: mapThreads(state.keyed),
    closed: state.closed.map((entry) => (entry.thread ? { ...entry, thread: externalizeThreadQueue(entry.thread, blobs) } : entry)),
  }
}

/**
 * Threads saved before checkpoints were commits held bare snapshots, under these names or under
 * `threadStart` as an object. A snapshot holds no commit to tell a pull from the turn's work, so they
 * are dropped and the thread's next turn takes a checkpoint of its own.
 */
function upgradeThread(thread: TabThread & { baseline?: unknown; turnBaseline?: unknown; turnHead?: unknown; turnStart?: unknown }): TabThread {
  const { baseline: _baseline, turnBaseline: _turnBaseline, turnHead: _turnHead, turnStart: _turnStart, threadStart, ...rest } = thread
  return { ...rest, ...(typeof threadStart === "string" ? { threadStart } : {}) }
}

/**
 * A window saved before keyed threads kept only each key's session, as `keys`. Each becomes a thread
 * with that session, so the key still resumes it.
 */
function keyedFromSessions(saved: { keys?: unknown }): Record<string, TabThread> {
  if (typeof saved.keys !== "object" || !saved.keys) return {}
  return Object.fromEntries(
    Object.entries(saved.keys as Record<string, unknown>).flatMap(([id, sessionId]) => {
      const key = id.slice(id.indexOf("\n") + 1)
      return typeof sessionId === "string" ? [[id, { key, sessionId }]] : []
    }),
  )
}

/** A tab saved before Comet ran more than one agent names none, and ran Claude Code. */
const withAgent = (tab: TabInfo): TabInfo => (tab.agent ? tab : { ...tab, agent: DEFAULT_AGENT })

/** The pane widths in `value` that are a positive number of points. The app clamps them to the window when it draws them. */
export function paneWidths(value: unknown): PaneWidths {
  const widths = (typeof value === "object" && value ? value : {}) as Record<string, unknown>
  const width = (key: keyof PaneWidths) => {
    const points = widths[key]
    return typeof points === "number" && Number.isFinite(points) && points > 0 ? { [key]: points } : {}
  }
  return { ...width("sidebar"), ...width("session") }
}

function isTab(value: unknown): value is TabInfo {
  const tab = value as Partial<TabInfo> | null
  return typeof tab?.id === "string" && typeof tab.title === "string" && typeof tab.project === "string" && Array.isArray(tab.terminals) && typeof tab.model === "string" && typeof tab.permissionMode === "string"
}
