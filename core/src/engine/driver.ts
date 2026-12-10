import type {
  AgentFeature,
  AgentId,
  AgentInfo,
  ContextReading,
  ImageAttachment,
  PermissionAnswer,
  PermissionMode,
  QueuedMessage,
  RunSettings,
  Skill,
  ThreadEvent,
  ThreadItem,
  ThreadSummary,
} from "@comet/protocol"
import { textStart } from "../platform/text"

/** How many threads a driver lists for a project. Enough for thread search to reach back months. */
export const THREAD_LIMIT = 200

export type Emit = (event: ThreadEvent) => void

/** How a driver renders Comet's own `show` visuals and tool rows without importing `tools/` or `visuals/`. */
export interface CometToolPresenter {
  readonly serverName: string
  visual(id: string, tool: string, input: unknown): Extract<ThreadItem, { type: "visual" }> | undefined
  summary(tool: string, input: unknown): string | undefined
  label(tool: string, summary: string, done: boolean): string
}

/** Fallback presenter when a driver is instantiated directly in isolation tests. */
export const NULL_PRESENTER: CometToolPresenter = {
  serverName: "comet",
  visual: () => undefined,
  summary: () => undefined,
  label: (tool, summary) => `${tool} ${summary}`.trim(),
}

/** Tools Comet offers a session over MCP, served from Engine's single `/mcp` endpoint. */
export interface McpEndpoint {
  readonly name: string
  readonly url: string
  /** The Authorization header that names the session to Comet. */
  readonly authorization: string
  readonly timeoutMs: number
  /** Built-in and read-only Comet tools auto-approved across permission modes. */
  readonly autoApprovedTools: readonly string[]
  /** What to tell the model about Comet's tools and available skills, added to its instructions. */
  readonly instructions: string
}

/** Approval policy for a tool call targeting Comet's internal MCP server. */
export type CometToolPolicy = "auto-approve" | "prompt-once"

/**
 * Single approval rule for Comet's own MCP server across every driver:
 * only tools listed in `tools.autoApprovedTools` are auto-approved; every other Comet tool
 * (including multiplexed external MCP tools and unparseable tool names) prompts per call and
 * never allows session-wide approval.
 */
export function cometToolPolicy(tools: Pick<McpEndpoint, "autoApprovedTools"> | undefined, toolName: string | undefined): CometToolPolicy {
  return toolName && tools?.autoApprovedTools.includes(toolName) ? "auto-approve" : "prompt-once"
}

/** Formats a detail line for multiplexed Comet MCP tools (`mcp_call`, `mcp_read_resource`), returning `undefined` otherwise. */
export function cometToolDetail(toolName: string | undefined, input: unknown, maxLength = 400): string | undefined {
  if (!toolName || !input || typeof input !== "object") return undefined
  const record = input as Record<string, unknown>
  let detail: string | undefined
  if (toolName === "mcp_call" && typeof record.server === "string" && typeof record.tool === "string") {
    detail = `${record.server}/${record.tool}: ${JSON.stringify(record.arguments ?? {})}`
  } else if (toolName === "mcp_read_resource" && typeof record.server === "string") {
    detail = typeof record.uri === "string" && record.uri ? `${record.server} ${record.uri}` : record.server
  }
  if (detail === undefined) return undefined
  if (detail.length <= maxLength) return detail
  return `${textStart(detail, Math.max(0, maxLength - 3))}...`
}

/** What a driver learned about itself. Each field replaces what Comet knew, and absent fields stay. */
export type DriverReading = Partial<
  Pick<AgentInfo, "state" | "problem" | "version" | "account" | "models" | "usage" | "usageProblem" | "signInLink">
>
/** Thread list/history store mirror exposed to drivers that rely on Comet's canonical mirror. */
export interface ThreadMirror {
  list(driver: AgentId, dir: string): ListedThread[]
  history(driver: AgentId, sessionId: string): ThreadItem[]
  delete(driver: AgentId, sessionId: string): void
}

/** Per-session live event recorder driven by `SessionRunner`. */
export interface SessionMirror {
  take(event: ThreadEvent): void
  bind(sessionId: string): void
  lost(): void
  renamed(title: string): void
  flush(): void
}

/** What Engine gives every driver: metadata, host settings, tool presentation, reading sink, and optional thread mirror. */
export interface DriverHost {
  readonly coreVersion: string
  readonly publish: (reading: DriverReading) => void
  /** Whether to compact a large thread that sat idle, read at each ask. */
  readonly compactIdle: () => boolean
  readonly presenter: CometToolPresenter
  readonly mirror?: ThreadMirror
}
export interface DriverSessionConfig {
  /** Immutable Comet thread ID in `LoopStore`. Stripped by `SessionRunner` so drivers never depend on Comet thread IDs. */
  readonly threadId?: string
  /** A session to continue, from an earlier run of Comet. */
  readonly resume?: string
  /**
   * Where a rewound thread resumes, as `threads.rewind` named it. The driver drops what follows
   * once the next turn runs, and `onResumedAt` says when that turn has ended.
   */
  readonly resumeAt?: string
  readonly onResumedAt?: () => void
  readonly settings: RunSettings
  /** Called when the driver names the session, so it can be resumed later. */
  readonly onSessionId: (id: string) => void
  /** Called when the driver lost the session, such as one it could not find to resume. */
  readonly onSessionLost?: () => void
  /** Called when the driver renames the session itself, such as from a `/rename` in a message. */
  readonly onRenamed?: (title: string) => void
  /** Called when the driver switched the session to another permission mode by itself. */
  readonly onModeChanged?: (mode: PermissionMode) => void
  /** Called when the driver moved its session into another folder with a tool of its own. */
  readonly onMoved?: (dir: string) => void
  /** Called when messages sent into a turn were not read so the queue keeps them first. */
  readonly onUnsent?: (messages: readonly QueuedMessage[]) => void
  readonly tools?: McpEndpoint
  /** Whether the session leaves no saved thread, such as work one agent hands another. */
  readonly ephemeral?: boolean
  /** A JSON schema each turn's final output follows. Only an agent with `structured-output` takes it. */
  readonly outputSchema?: Readonly<Record<string, unknown>>
}
export interface DriverSession {
  readonly busy: boolean
  send(text: string, images?: readonly ImageAttachment[]): void
  steer?(text: string, images?: readonly ImageAttachment[]): void
  readonly refusesSteers?: boolean
  owedTurn?(): Promise<void> | undefined
  interrupt(): Promise<void>
  forceStop(): boolean
  configure(settings: RunSettings): Promise<void>
  answerPermission(requestId: string, answer: PermissionAnswer): void
  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined): void
  stopTasks?(ids: readonly string[]): Promise<void>
  rewind?(messageId: string): Promise<Rewound>
  restoreFiles?(messageId: string): Promise<void>
  close(): void
}
/** Where a thread stands after a rewind. */
export type Rewound =
  | { readonly empty: true }
  | { readonly empty: false; readonly resumeAt?: string }

/** A thread as a driver lists it. `dir` is the folder it started in, when the driver records one. */
export type ListedThread = Omit<ThreadSummary, "agent" | "project"> & { readonly dir?: string }

export interface DriverThreads {
  list(dir: string): Promise<ListedThread[]>
  history(dir: string, threadId: string): Promise<ThreadItem[]>
  context(dir: string, threadId: string): Promise<ContextReading | undefined>
  rename?(dir: string, threadId: string, title: string): Promise<void>
  fork?(dir: string, threadId: string, copy: { readonly title: string; readonly messageId?: string }): Promise<string>
  delete?(dir: string, threadId: string): Promise<void>
  rewind?(dir: string, threadId: string, messageId: string): Promise<Rewound>
}
/** Narrow Driver SPI implemented by each coding harness (`claude`, `codex`, `antigravity`). */
export interface Driver {
  readonly id: AgentId
  readonly name: string
  readonly features: readonly AgentFeature[]
  /** Built-in slash commands natively executed by this driver inside a session. */
  readonly builtinCommands?: readonly Skill[]
  readonly movesThreads?: boolean
  /** True when `threads.list(dir)` already returns threads across all worktrees of the repo, avoiding redundant per-worktree scans. */
  readonly listsRepoThreads?: boolean
  readonly drawsVisuals?: boolean
  /** True when the harness executes known slash commands found anywhere inside a prompt rather than only at the start. */
  readonly escapesMidPromptSlashCommands?: boolean
  inspect(): Promise<void>
  refreshUsage(): Promise<void>
  open(dir: string, emit: Emit, options: DriverSessionConfig): DriverSession
  readonly threads: DriverThreads
  update?(): Promise<void>
  install?(signal: AbortSignal): Promise<void>
  signIn?(signal: AbortSignal): Promise<void>
  close(): void
}
/** Fails with a sentence the user reads when a driver lacks what was asked of it. */
export function requireFeature(agent: Pick<Driver, "name" | "features">, feature: AgentFeature, action: string) {
  if (!agent.features.includes(feature)) throw new Error(`${agent.name} cannot ${action}.`)
}
