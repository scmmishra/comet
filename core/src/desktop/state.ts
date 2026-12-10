import { DEFAULT_AGENT, type AgentId, type ContextReading, type PaneWidths, type PluginLayout, type QueuedMessage, type TabInfo } from "@comet/protocol"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { instanceHome, writeJsonFile, writeJsonFileAsync } from "../platform/data-files"

export interface WaitingMessage extends QueuedMessage {
  readonly newWorktree?: boolean
}

export interface Handoff {
  readonly from: string
  readonly fromModel?: string
  readonly toModel?: string
  readonly rewind?: { readonly at: string; readonly from: string }
}

export interface TabThread {
  readonly id?: string
  readonly sessionId?: string
  readonly agent?: AgentId
  readonly threadStart?: string
  readonly turnFrom?: string
  readonly turnTo?: string
  /** A restored session is not live until its next message, so it cannot be asked. */
  readonly context?: ContextReading
  readonly branch?: string
  readonly key?: string
  readonly rewind?: { readonly at: string; readonly from: string }
  readonly movedAt?: string
  readonly handoff?: Handoff
}

export interface ClosedTab {
  readonly tab: TabInfo
  readonly index: number
  readonly threadId?: string
  readonly layout?: PluginLayout
}

export interface WindowState {
  readonly tabs: readonly TabInfo[]
  readonly active?: string
  readonly tabThreads: Readonly<Record<string, string>>
  readonly recent: readonly string[]
  readonly layouts: Readonly<Record<string, PluginLayout>>
  readonly closed: readonly ClosedTab[]
  readonly widths: PaneWidths
}

export const keyedId = (project: string, key: string) => `${project}\n${key}`

export const keyedProject = (id: string) => id.slice(0, id.indexOf("\n"))

export const threadRef = (agent: AgentId, sessionId: string) => `${agent}\n${sessionId}`

export const refSession = (ref: string) => ref.slice(ref.indexOf("\n") + 1)

export const refAgent = (ref: string) => ref.slice(0, ref.indexOf("\n")) as AgentId

export const handOffAgain = ({ toModel: _, ...handoff }: Handoff): Handoff => handoff

// Keeps the queues of dev Comet (`COMET_INSTANCE=native`) and installed Comet apart in the shared `comet.db`.
export const instanceQueuePrefix = () => (process.env.COMET_INSTANCE ? `${process.env.COMET_INSTANCE}:` : "")

export const tabQueueOwner = (tabId: string) => `tab:${instanceQueuePrefix()}${tabId}`
export const closedQueueOwner = (tabId: string) => `closed:${instanceQueuePrefix()}${tabId}`
export const keyedQueueOwner = (project: string, key: string) => `key:${project}\n${key}`

export const windowStatePath = () => join(instanceHome(), "window.json")

export const emptyWindowState = (): WindowState => ({
  tabs: [],
  tabThreads: {},
  recent: [],
  layouts: {},
  closed: [],
  widths: {},
})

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

export const withAgent = (tab: TabInfo): TabInfo => (tab.agent ? tab : { ...tab, agent: DEFAULT_AGENT })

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
