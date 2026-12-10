
export interface CodexTurn {
  readonly id: string
  readonly items: readonly CodexItem[]
  readonly status: "completed" | "interrupted" | "failed" | "inProgress"
  readonly error: TurnError | null
  readonly startedAt: number | null
  readonly completedAt: number | null
  readonly durationMs: number | null
}

export interface TurnError {
  readonly message: string
  readonly additionalDetails?: string | null
  readonly codexErrorInfo?: string | Readonly<Record<string, unknown>> | null
}

export interface ThreadStatus {
  readonly type: "notLoaded" | "idle" | "systemError" | "active"
}

export interface CodexThread {
  readonly id: string
  readonly name: string | null
  readonly preview: string
  readonly updatedAt: number
  readonly gitInfo: { readonly branch: string | null } | null
  readonly turns: readonly CodexTurn[]
}

export type UserInput = { readonly type: "text"; readonly text: string } | { readonly type: "image"; readonly url: string } | { readonly type: "localImage"; readonly path: string }

export type FileChangeKind = { readonly type: "add" } | { readonly type: "delete" } | { readonly type: "update"; readonly move_path: string | null }

export interface FileUpdate {
  readonly path: string
  readonly kind: FileChangeKind
  readonly diff: string
}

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
  | { readonly type: "imageView"; readonly id: string; readonly path: string }
  | {
      readonly type: "collabAgentToolCall"
      readonly id: string
      readonly tool: string
      readonly status: "inProgress" | "completed" | "failed"
      readonly receiverThreadIds: readonly string[]
      readonly prompt: string | null
      readonly agentsStates?: Readonly<Record<string, AgentState>>
    }
  | { readonly type: "subAgentActivity"; readonly id: string; readonly kind: "started" | "interacted" | "interrupted" | "completed"; readonly agentThreadId: string; readonly agentPath: string }
  | {
      readonly type: "imageGeneration"
      readonly id: string
      readonly status: string
      readonly revisedPrompt: string | null
      readonly failure: { readonly type: string } | null
      readonly savedPath?: string
    }
)

export type WebSearchAction =
  | { readonly type: "search"; readonly query?: string | null; readonly queries?: readonly string[] | null }
  | { readonly type: "openPage"; readonly url?: string | null }
  | { readonly type: "findInPage"; readonly url?: string | null; readonly pattern?: string | null }
  | { readonly type: "other" }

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
  readonly defaultServiceTier?: string | null
}

export type CodexAccount =
  | { readonly type: "chatgpt"; readonly email: string | null; readonly planType: string; readonly workspaceName: string | null }
  | { readonly type: "apiKey" }
  | { readonly type: "amazonBedrock" }
  | { readonly type: "gcp" }

export interface AccountRead {
  readonly account: CodexAccount | null
  readonly requiresOpenaiAuth: boolean
}

export interface RateLimitWindow {
  readonly usedPercent: number
  readonly windowDurationMins: number | null
  readonly resetsAt: number | null
}

export interface RateLimitSnapshot {
  readonly limitId: string | null
  readonly planType?: string | null
  readonly primary: RateLimitWindow | null
  readonly secondary: RateLimitWindow | null
}

export interface TokenUsageBucket {
  readonly totalTokens: number
  readonly inputTokens?: number
  readonly cachedInputTokens?: number
  readonly outputTokens?: number
  readonly reasoningOutputTokens?: number
}

export interface TokenUsage {
  readonly last: TokenUsageBucket
  readonly total?: TokenUsageBucket
  readonly modelContextWindow: number | null
}

export interface CodexSkill {
  readonly name: string
  readonly description: string
  readonly scope: "user" | "repo" | "system" | "admin"
  readonly enabled: boolean
  readonly pluginId: string | null
  readonly path: string
}

export interface CodexMcpConfig {
  readonly command?: string
  readonly args?: readonly string[]
  readonly url?: string
  readonly enabled?: boolean
}

export interface CodexConfigLayer {
  readonly name: { readonly type: string }
  readonly config: { readonly mcp_servers?: Readonly<Record<string, CodexMcpConfig>> } | null
  readonly disabledReason: string | null
}

export type ReasoningSummary = "auto" | "concise" | "detailed" | "none"

export interface CodexConfigRead {
  readonly config: CodexConfig
  readonly layers: readonly CodexConfigLayer[] | null
}

export interface CodexConfig {
  readonly mcp_servers?: Readonly<Record<string, CodexMcpConfig>>
  readonly model_reasoning_summary?: ReasoningSummary | null
  readonly developer_instructions?: string | null
  readonly model?: string | null
  readonly model_reasoning_effort?: string | null
  readonly service_tier?: string | null
}

export interface CodexMcpStatus {
  readonly name: string
  readonly tools: Readonly<Record<string, unknown>>
  readonly toolsError: string | null
  readonly authStatus: "unknown" | "unsupported" | "notLoggedIn" | "bearerToken" | "oAuth"
}

export interface McpStartup {
  readonly name: string
  readonly status: "starting" | "ready" | "failed" | "cancelled"
  readonly error: string | null
}

export interface HookEntry {
  readonly kind: "warning" | "stop" | "feedback" | "context" | "error"
  readonly text: string
}

export interface HookCompleted {
  readonly turnId: string | null
  readonly run: {
    readonly eventName: string
    readonly status: "running" | "completed" | "failed" | "blocked" | "stopped"
    readonly entries: readonly HookEntry[]
  }
}

export interface BackgroundTerminals {
  readonly data: readonly { readonly processId: string }[]
  readonly nextCursor: string | null
}

export interface PlanUpdate {
  readonly turnId: string
  readonly explanation?: string | null
  readonly plan: readonly { readonly step: string; readonly status: "pending" | "inProgress" | "completed" }[]
}

export interface AutoReview {
  readonly targetItemId?: string | null
  readonly review: { readonly status: "inProgress" | "approved" | "denied" | "timedOut" | "aborted"; readonly rationale?: string | null }
}
