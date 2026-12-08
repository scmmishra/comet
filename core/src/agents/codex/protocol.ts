// The parts of Codex's app-server protocol that Comet reads, written by hand from the schema that
// `codex app-server generate-ts` prints. Each type lists only the fields Comet reads.

export interface CodexTurn {
  readonly id: string
  readonly items: readonly CodexItem[]
  readonly status: "completed" | "interrupted" | "failed" | "inProgress"
  /** Why the turn failed. Codex may add details, such as the provider's own words, to its short message. */
  readonly error: TurnError | null
  /** Seconds since the epoch. A turn queued behind another has none yet. */
  readonly startedAt: number | null
  readonly completedAt: number | null
  readonly durationMs: number | null
}

/** Why a turn failed, or why Codex retries a request in it. */
export interface TurnError {
  readonly message: string
  readonly additionalDetails?: string | null
  /** What kind of failure it is: a code such as "serverOverloaded", or an object keyed by one, such as `{ httpConnectionFailed: … }`. */
  readonly codexErrorInfo?: string | Readonly<Record<string, unknown>> | null
}

/** What a loaded thread does, as `thread/read` gives it. A thread is `active` while a turn runs. */
export interface ThreadStatus {
  readonly type: "notLoaded" | "idle" | "systemError" | "active"
}

export interface CodexThread {
  readonly id: string
  readonly name: string | null
  /** Usually the thread's first message. */
  readonly preview: string
  /** Seconds since the epoch. */
  readonly updatedAt: number
  readonly gitInfo: { readonly branch: string | null } | null
  /** Filled only by `thread/read` with `includeTurns`, `thread/resume` and `thread/fork`. */
  readonly turns: readonly CodexTurn[]
}

/** What the user sent: text, or an image as a URL, which Comet makes a data URL. */
export type UserInput = { readonly type: "text"; readonly text: string } | { readonly type: "image"; readonly url: string } | { readonly type: "localImage"; readonly path: string }

export type FileChangeKind = { readonly type: "add" } | { readonly type: "delete" } | { readonly type: "update"; readonly move_path: string | null }

export interface FileUpdate {
  readonly path: string
  readonly kind: FileChangeKind
  /** A unified diff for an update. An added or deleted file's whole text. */
  readonly diff: string
}

/** One item of a turn. The lifecycle times come from history, when Codex recorded them. */
export type CodexItem = { readonly startedAtMs?: number | null; readonly completedAtMs?: number | null } & (
  | { readonly type: "userMessage"; readonly id: string; readonly clientId: string | null; readonly content: readonly UserInput[] }
  | { readonly type: "agentMessage"; readonly id: string; readonly text: string; readonly phase?: "commentary" | "partial_answer" | "final_answer" | null }
  | { readonly type: "reasoning"; readonly id: string; readonly summary: readonly string[]; readonly content: readonly string[] }
  | {
      readonly type: "commandExecution"
      readonly id: string
      readonly command: string
      readonly status: "inProgress" | "completed" | "failed" | "declined"
      readonly aggregatedOutput: string | null
      readonly exitCode: number | null
      /** The terminal session the command runs in, which may outlive its turn in the background. */
      readonly processId?: string | null
    }
  | { readonly type: "fileChange"; readonly id: string; readonly changes: readonly FileUpdate[]; readonly status: "inProgress" | "completed" | "failed" | "declined" }
  | {
      readonly type: "mcpToolCall"
      readonly id: string
      readonly server: string
      readonly tool: string
      readonly status: "inProgress" | "completed" | "failed"
      readonly arguments: unknown
      readonly result: { readonly content: readonly unknown[] } | null
      readonly error: { readonly message: string } | null
    }
  | { readonly type: "webSearch"; readonly id: string; readonly query: string; readonly action?: WebSearchAction | null }
  | { readonly type: "contextCompaction"; readonly id: string }
  /** An image Codex looked at, by its path. */
  | { readonly type: "imageView"; readonly id: string; readonly path: string }
  | {
      readonly type: "collabAgentToolCall"
      readonly id: string
      readonly tool: string
      readonly status: "inProgress" | "completed" | "failed"
      readonly receiverThreadIds: readonly string[]
      readonly prompt: string | null
      /** The state of each agent the call names, by its thread. */
      readonly agentsStates?: Readonly<Record<string, AgentState>>
    }
  | { readonly type: "subAgentActivity"; readonly id: string; readonly kind: "started" | "interacted" | "interrupted" | "completed"; readonly agentThreadId: string; readonly agentPath: string }
  | {
      readonly type: "imageGeneration"
      readonly id: string
      /** Such as "completed" or "failed". The schema does not list the values. */
      readonly status: string
      /** The prompt the image was made from, as the model rewrote it. */
      readonly revisedPrompt: string | null
      readonly failure: { readonly type: string } | null
      /** Where Codex saved the image, once it has. */
      readonly savedPath?: string
    }
)

/** What a web search did. Codex may leave out any of its values. */
export type WebSearchAction =
  | { readonly type: "search"; readonly query?: string | null; readonly queries?: readonly string[] | null }
  | { readonly type: "openPage"; readonly url?: string | null }
  | { readonly type: "findInPage"; readonly url?: string | null; readonly pattern?: string | null }
  | { readonly type: "other" }

/** What Codex reports about one of its agents in a collab call: its state, and its last message once it ended. */
export interface AgentState {
  readonly status: "pendingInit" | "running" | "interrupted" | "completed" | "errored" | "shutdown" | "notFound"
  readonly message?: string | null
}

export interface CodexModel {
  readonly id: string
  readonly displayName: string
  readonly description: string
  readonly hidden: boolean
  readonly isDefault: boolean
  readonly supportedReasoningEfforts: readonly { readonly reasoningEffort: string }[]
  readonly defaultReasoningEffort: string
  readonly serviceTiers: readonly { readonly id: string }[]
  /** The tier the model runs at when a turn names none. */
  readonly defaultServiceTier?: string | null
}

export type CodexAccount =
  | { readonly type: "chatgpt"; readonly email: string | null; readonly planType: string; readonly workspaceName: string | null }
  | { readonly type: "apiKey" }
  | { readonly type: "amazonBedrock" }
  | { readonly type: "gcp" }

/** What `account/read` gives. Codex needs an OpenAI sign-in only when its config sends it to OpenAI. */
export interface AccountRead {
  readonly account: CodexAccount | null
  readonly requiresOpenaiAuth: boolean
}

export interface RateLimitWindow {
  readonly usedPercent: number
  readonly windowDurationMins: number | null
  /** Seconds since the epoch. */
  readonly resetsAt: number | null
}

/** A plan's usage limits. An update may leave a window null, which means it is unknown, not gone. */
export interface RateLimitSnapshot {
  readonly limitId: string | null
  /** The account's plan, such as "free" or "plus". An update may leave it out. */
  readonly planType?: string | null
  readonly primary: RateLimitWindow | null
  readonly secondary: RateLimitWindow | null
}

export interface TokenUsage {
  readonly last: { readonly totalTokens: number }
  readonly modelContextWindow: number | null
}

/** A skill as `skills/list` gives it. A plugin's skill names its plugin, such as "pdf@openai-primary-runtime". */
export interface CodexSkill {
  readonly name: string
  readonly description: string
  readonly scope: "user" | "repo" | "system" | "admin"
  readonly enabled: boolean
  readonly pluginId: string | null
  /** Its SKILL.md. */
  readonly path: string
}

/** An MCP server as Codex's config describes it. */
export interface CodexMcpConfig {
  readonly command?: string
  readonly args?: readonly string[]
  readonly url?: string
  readonly enabled?: boolean
}

/** One file of Codex's config, as `config/read` with `includeLayers` gives it, the strongest first. */
export interface CodexConfigLayer {
  /** Such as "user", "project" or "system". */
  readonly name: { readonly type: string }
  readonly config: { readonly mcp_servers?: Readonly<Record<string, CodexMcpConfig>> } | null
  /** Why Codex skips the layer, such as a project the user has not trusted. */
  readonly disabledReason: string | null
}

/** How much of its reasoning the model sums up. */
export type ReasoningSummary = "auto" | "concise" | "detailed" | "none"

export interface CodexConfigRead {
  readonly config: CodexConfig
  readonly layers: readonly CodexConfigLayer[] | null
}

/** Codex's config, as the layers join it. */
export interface CodexConfig {
  readonly mcp_servers?: Readonly<Record<string, CodexMcpConfig>>
  readonly model_reasoning_summary?: ReasoningSummary | null
  /** What the user tells the model in every thread, beside Codex's own instructions. */
  readonly developer_instructions?: string | null
  /** The model, effort and service tier the user runs by default, such as "fast". */
  readonly model?: string | null
  readonly model_reasoning_effort?: string | null
  readonly service_tier?: string | null
}

/** A server as `mcpServerStatus/list` gives it. */
export interface CodexMcpStatus {
  readonly name: string
  readonly tools: Readonly<Record<string, unknown>>
  /** Why Codex could not list its tools, such as a server that failed to start. */
  readonly toolsError: string | null
  readonly authStatus: "unknown" | "unsupported" | "notLoggedIn" | "bearerToken" | "oAuth"
}

/** How one of a thread's MCP servers is starting, as `mcpServer/startupStatus/updated` says. */
export interface McpStartup {
  readonly name: string
  readonly status: "starting" | "ready" | "failed" | "cancelled"
  readonly error: string | null
}

/** One line a hook run reported. */
export interface HookEntry {
  readonly kind: "warning" | "stop" | "feedback" | "context" | "error"
  readonly text: string
}

/** A hook run that ended, as `hook/completed` gives it. A hook that ends the turn has status `stopped`, and its reason in `stop` entries. */
export interface HookCompleted {
  readonly turnId: string | null
  readonly run: {
    readonly eventName: string
    readonly status: "running" | "completed" | "failed" | "blocked" | "stopped"
    readonly entries: readonly HookEntry[]
  }
}

/** A page of the terminals a thread still runs in the background, as `thread/backgroundTerminals/list` gives it. */
export interface BackgroundTerminals {
  readonly data: readonly { readonly processId: string }[]
  readonly nextCursor: string | null
}

/** The whole plan of a turn, as `turn/plan/updated` sends it each time it changes. */
export interface PlanUpdate {
  readonly turnId: string
  readonly explanation?: string | null
  readonly plan: readonly { readonly step: string; readonly status: "pending" | "inProgress" | "completed" }[]
}

/** What Codex's Auto-review decided about an action, as `item/autoApprovalReview/completed` says. `targetItemId` names the item it reviewed. */
export interface AutoReview {
  readonly targetItemId?: string | null
  readonly review: { readonly status: "inProgress" | "approved" | "denied" | "timedOut" | "aborted"; readonly rationale?: string | null }
}
