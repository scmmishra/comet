import {
  PERMISSION_MODES, type AgentFeature, type AgentId, type AgentInfo, type ContextReading, type ImageAttachment, type ModelOption, type Opened, type PermissionAnswer, type PermissionMode,
  type QueuedMessage, type RunSettings, type Skill, type ThreadEvent, type ThreadItem, type ThreadSummary,
} from "@comet/protocol"
import { textStart } from "../platform/text"

export const THREAD_LIMIT = 200
/** A session with no work closes its agent's process after this long. */
export const IDLE_CLOSE_MS = 20 * 60_000
/** Every mode but plan, which only Claude Code has. */
export const MODES_WITHOUT_PLAN = PERMISSION_MODES.filter((mode) => mode !== "plan")
export type Emit = (event: ThreadEvent) => void
/** What the agent says of a call of a Comet tool, beside its input. Only its driver knows the keys. */
export type CallMeta = Readonly<Record<string, unknown>>

export interface CometToolPresenter {
  readonly serverName: string
  visual(id: string, tool: string, input: unknown): Extract<ThreadItem, { type: "visual" }> | undefined
  opened(tool: string, input: unknown): Opened | undefined
  summary(tool: string, input: unknown): string | undefined
  label(tool: string, summary: string, done: boolean): string
}

export const NULL_PRESENTER: CometToolPresenter = {
  serverName: "comet",
  visual: () => undefined,
  opened: () => undefined,
  summary: () => undefined,
  label: (tool, summary) => `${tool} ${summary}`.trim(),
}

export interface McpEndpoint {
  readonly name: string; readonly url: string; readonly authorization: string
  readonly timeoutMs: number; readonly autoApprovedTools: readonly string[]; readonly instructions: string
}

export type CometToolPolicy = "auto-approve" | "prompt-once"
export type ToolPolicyScope = Pick<McpEndpoint, "name" | "autoApprovedTools">

const DEFAULT_TOOLS: ToolPolicyScope = { name: "comet", autoApprovedTools: [] }
export const cometToolScope = (tools?: ToolPolicyScope | string): ToolPolicyScope =>
  typeof tools === "string" ? { name: tools, autoApprovedTools: [] } : (tools ?? DEFAULT_TOOLS)

// Every Comet tool not in `autoApprovedTools` prompts per call and never allows session-wide approval.
export const cometToolPolicy = (tools: Pick<McpEndpoint, "autoApprovedTools"> | undefined, toolName: string | undefined): CometToolPolicy =>
  toolName && tools?.autoApprovedTools.includes(toolName) ? "auto-approve" : "prompt-once"

export const clampCometAnswer = (blocked: boolean, answer: PermissionAnswer): PermissionAnswer =>
  blocked && answer === "allow-session" ? "allow" : answer

export function presentCometTool(
  presenter: CometToolPresenter,
  id: string,
  toolName: string,
  input: unknown,
  done: boolean,
  result?: Extract<ThreadItem, { type: "tool" }>["result"],
): ThreadItem | undefined {
  const visual = presenter.visual(id, toolName, input)
  if (visual) return visual
  const summary = presenter.summary(toolName, input)
  if (summary === undefined) return undefined
  const opened = presenter.opened(toolName, input)
  return {
    type: "tool",
    id,
    name: `${presenter.serverName}.${toolName}`,
    summary,
    kind: "other",
    label: presenter.label(toolName, summary, done).replace(/\s+/g, " ").trim(),
    ...(result ? { result } : {}),
    ...(opened ? { opened } : {}),
  }
}

export function cometToolDetail(toolName: string | undefined, input: unknown, maxLength = 400): string | undefined {
  if (!toolName || !input || typeof input !== "object") return undefined
  const record = input as Record<string, unknown>
  let detail: string | undefined
  if (toolName === "mcp_call" && typeof record.server === "string" && typeof record.tool === "string") {
    detail = `${record.server}/${record.tool}: ${JSON.stringify(record.arguments ?? {})}`
  } else if (toolName === "mcp_read_resource" && typeof record.server === "string") {
    detail = typeof record.uri === "string" && record.uri ? `${record.server} ${record.uri}` : record.server
  }
  return detail === undefined || detail.length <= maxLength ? detail : `${textStart(detail, Math.max(0, maxLength - 3))}...`
}

export type DriverReading = Partial<Pick<AgentInfo, "state" | "problem" | "version" | "account" | "models" | "usage" | "usageProblem" | "signInLink">>

export interface ThreadMirror {
  list(driver: AgentId, dir: string): ListedThread[]
  history(driver: AgentId, sessionId: string): ThreadItem[]
}

export interface SessionMirror {
  take(event: ThreadEvent): void
  bind(sessionId: string): void
  lost(): void
  renamed(title: string): void
  flush(): void
}

export interface DriverHost {
  readonly coreVersion: string
  readonly publish: (reading: DriverReading) => void
  readonly compactIdle: () => boolean
  readonly presenter: CometToolPresenter
  readonly mirror?: ThreadMirror
}

export interface DriverSessionConfig {
  readonly threadId?: string; readonly resume?: string; readonly resumeAt?: string; readonly onResumedAt?: () => void
  readonly settings: RunSettings; readonly onSessionId: (id: string) => void; readonly onSessionLost?: () => void
  readonly onRenamed?: (title: string) => void; /** The agent changed its own mode. `planApproved` says that the user approved its plan, which ends plan mode. */
  readonly onModeChanged?: (mode: PermissionMode, planApproved?: boolean) => void
  readonly onMoved?: (dir: string) => void
  /** The agent's process is gone, with every subagent and command in it. The driver calls it before it reports any of that, and says what happened. */
  readonly onExit?: (why: string) => void; readonly onUnsent?: (messages: readonly QueuedMessage[]) => void
  readonly tools?: McpEndpoint; readonly ephemeral?: boolean; readonly reportsIdle?: boolean; readonly outputSchema?: Readonly<Record<string, unknown>>
}

export interface DriverSession {
  readonly busy: boolean
  send(text: string, images?: readonly ImageAttachment[], clientId?: string): void
  steer?(text: string, images?: readonly ImageAttachment[], clientId?: string): void
  readonly refusesSteers?: boolean
  owedTurn?(): Promise<void> | undefined
  interrupt(): Promise<void>
  forceStop(): boolean
  configure(settings: RunSettings): Promise<void>
  answerPermission(requestId: string, answer: PermissionAnswer): void
  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined): void
  stopTasks?(ids: readonly string[]): Promise<void>
  /** The agent's own subagent that made a call of Comet's tools. Undefined for a call of the agent itself. */
  callerOf?(meta: CallMeta): string | undefined
  rewind?(messageId: string): Promise<Rewound>
  restoreFiles?(messageId: string): Promise<void>
  close(): void
}

export type Rewound = { readonly empty: true } | { readonly empty: false; readonly resumeAt?: string }
export type ListedThread = Omit<ThreadSummary, "agent" | "project"> & { readonly dir?: string }

export interface DriverThreads {
  /** The threads of a repo, given every checkout of it, the main one first. */
  list(checkouts: readonly string[]): Promise<ListedThread[]>
  /** With `withinMs`, fails once the agent has taken that long. */
  history(dir: string, threadId: string, withinMs?: number): Promise<ThreadItem[]>
  context(dir: string, threadId: string): Promise<ContextReading | undefined>
  /** What tells one state of the agent's own record of a thread from the next, read without its turns, and the latest time that state can be from. An agent whose history is Comet's mirror has none. */
  changedAt?(dir: string, threadId: string): Promise<{ readonly stamp: string; readonly at: number } | undefined>
  rename?(dir: string, threadId: string, title: string): Promise<void>
  fork?(dir: string, threadId: string, copy: { readonly title: string; readonly messageId?: string }): Promise<string>
  /** Removes the agent's own session, and leaves Comet's thread. */
  delete?(dir: string, sessionId: string): Promise<void>
  rewind?(dir: string, threadId: string, messageId: string): Promise<Rewound>
}

export interface Driver {
  readonly id: AgentId; readonly name: string; readonly features: readonly AgentFeature[]
  readonly movesThreads?: boolean; readonly drawsVisuals?: boolean
  readonly escapesMidPromptSlashCommands?: boolean
  inspect(): Promise<void>
  refreshUsage(): Promise<void>
  open(dir: string, emit: Emit, options: DriverSessionConfig): DriverSession
  readonly threads: DriverThreads
  commands?(dir: string): Promise<Skill[] | null>
  /** The models as they run in this folder, if the folder's own config can change that. Null when the agent cannot say yet. */
  models?(dir: string): Promise<readonly ModelOption[] | null>
  update?(): Promise<void>
  install?(signal: AbortSignal): Promise<void>
  signIn?(signal: AbortSignal): Promise<void>
  close(): void
}

export const canSteer = (agent: Pick<Driver, "features">, session: DriverSession) => agent.features.includes("steer") && !session.refusesSteers

export function requireFeature(agent: Pick<Driver, "name" | "features">, feature: AgentFeature, action: string) {
  if (!agent.features.includes(feature)) throw new Error(`${agent.name} cannot ${action}.`)
}
