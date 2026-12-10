import { DEFAULT_AGENT, type AgentId, type ContextReading, type PaneWidths, type PluginLayout, type TabInfo } from "@comet/protocol"
import { realpathSync } from "node:fs"
import { join } from "node:path"
import type { StoredHandoff, StoredQueueMessage, StoredRewind } from "../engine/store"
import { instanceHome, readJsonFile, writeJsonFile, writeJsonFileAsync } from "../platform/data-files"

export type WaitingMessage = StoredQueueMessage
export type Handoff = StoredHandoff

export interface TabThread {
  readonly id?: string; readonly sessionId?: string; readonly agent?: AgentId
  readonly threadStart?: string; readonly turnFrom?: string; readonly turnTo?: string
  /** A restored session is not live until its next message, so it cannot be asked. */
  readonly context?: ContextReading; readonly branch?: string; readonly key?: string
  readonly rewind?: StoredRewind; readonly movedAt?: string; readonly handoff?: Handoff
}
export interface ClosedTab { readonly tab: TabInfo; readonly index: number; readonly threadId?: string; readonly layout?: PluginLayout }
export interface WindowState {
  readonly tabs: readonly TabInfo[]; readonly active?: string; readonly tabThreads: Readonly<Record<string, string>>
  readonly recent: readonly string[]; readonly layouts: Readonly<Record<string, PluginLayout>>; readonly closed: readonly ClosedTab[]; readonly widths: PaneWidths
}

export const keyedId = (project: string, key: string) => `${project}\n${key}`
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

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
export const withAgent = (tab: TabInfo): TabInfo => (tab.agent ? tab : { ...tab, agent: DEFAULT_AGENT })
export const isTab = (v: unknown): v is TabInfo =>
  isRecord(v) && ["id", "title", "project", "model", "permissionMode"].every((k) => typeof v[k] === "string") && Array.isArray(v.terminals)
export const realPath = (dir: string): string => { try { return realpathSync(dir) } catch { return dir } }

export function paneWidths(value: unknown): PaneWidths {
  if (!isRecord(value)) return {}
  const out: { sidebar?: number; session?: number } = {}
  for (const k of ["sidebar", "session"] as const) if (typeof value[k] === "number" && Number.isFinite(value[k]) && value[k] > 0) out[k] = value[k]
  return out
}

export const emptyWindowState = (): WindowState => ({ tabs: [], tabThreads: {}, recent: [], layouts: {}, closed: [], widths: {} })

export function parseWindowState(raw: unknown): WindowState {
  if (!isRecord(raw)) return emptyWindowState()
  return {
    tabs: Array.isArray(raw.tabs) ? raw.tabs.filter(isTab).map(withAgent) : [],
    ...(typeof raw.active === "string" ? { active: raw.active } : {}),
    tabThreads: isRecord(raw.tabThreads) ? Object.fromEntries(Object.entries(raw.tabThreads).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].length > 0)) : {},
    recent: Array.isArray(raw.recent) ? raw.recent.filter((dir): dir is string => typeof dir === "string") : [],
    layouts: isRecord(raw.layouts) ? (raw.layouts as Record<string, PluginLayout>) : {},
    closed: Array.isArray(raw.closed)
      ? raw.closed
          .filter((e): e is Record<string, unknown> & { tab: TabInfo; index: number } => isRecord(e) && isTab(e.tab) && Number.isInteger(e.index))
          .map((e) => ({ tab: withAgent(e.tab), index: e.index, ...(typeof e.threadId === "string" && e.threadId ? { threadId: e.threadId } : {}), ...(e.layout ? { layout: e.layout as PluginLayout } : {}) }))
      : [],
    widths: paneWidths(raw.widths),
  }
}

export const loadWindowState = (path: string): WindowState => parseWindowState(readJsonFile(path))
export const saveWindowState = (path: string, state: WindowState) => writeJsonFile(path, state)
export const saveWindowStateAsync = (path: string, state: WindowState): Promise<void> => writeJsonFileAsync(path, state)
