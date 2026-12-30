
import type { IconName } from "./icon-names"

export { ICON_NAMES, type IconName } from "./icon-names"

export interface CoreReady {
  readonly socket: string
  readonly pid: number
}

// From version 2 the core says which subagents leave a thread's list. An older client drops them by its own rule.
export const PROTOCOL_VERSION = 2
export const MIN_PROTOCOL_VERSION = 1
export const REMOTE_CLOSE_REJECTED = 4003
export const REMOTE_CLOSE_AUTH_TIMEOUT = 4004
export const REMOTE_CLOSE_PAIR_TIMEOUT = 4005
export const REMOTE_CLOSE_RATE_LIMITED = 4008
// A client that lists this in its hello leaves its terminals' questions to the core.
export const TERMINAL_ANSWERS = "terminal-answers"
// A client that lists `terminal-snapshot:<format>` reads terminal snapshots of that format, which names the Ghostty
// commit both sides build from. It is not in PROTOCOL_FEATURES, since only the terminal library knows the format.
export const TERMINAL_SNAPSHOT = "terminal-snapshot"
// A client that lists this in its hello gets a thread's history only when it asks with `thread.load`, never because a
// tab came to the front. It is not in PROTOCOL_FEATURES, since the Mac app, which says every feature, reads the front tab.
export const HISTORY_ON_REQUEST = "history-on-request"
// A paired device that lists this in its hello reads deflated frames (`deflated-frame.ts`). The core sends it large messages
// as such. It is not in PROTOCOL_FEATURES, since the Mac app, which says every feature, has a local socket, where nothing is deflated.
export const DEFLATED_FRAMES = "deflated-frames"
// A client that lists this in its hello gets `done` for a request with a `reqId` that ended with no reply of its own. A
// core that does not list it says nothing then.
export const REQUEST_DONE = "request-done"
// A core that lists this takes `merge` in a project's change. An older core reads such a change as an empty `settings`,
// which clears the project's settings.
export const PROJECT_MERGE = "project-merge"
// A core that lists this answers `project.get` for the `models` part. An older core answers a part it does not know with an error.
export const PROJECT_MODELS = "project-models"
// A core that lists this takes `subagentId` in `thread.fork`. An older core would fork the tab's own thread.
export const FORK_SUBAGENT = "fork-subagent"
// A core that lists this names the tabs of a deleted thread anew. With an older core the client that deletes it does.
export const DELETE_RETITLES = "delete-retitles"
// A client that lists this in its hello takes a layout whose `lateSidebar` and `latePanels` are still to come. Another gets only whole layouts.
export const PARTIAL_LAYOUTS = "partial-layouts"
// A client that lists this in its hello knows the permission mode `plan`. Any other reads `default` in its place.
export const PLAN_MODE = "plan-mode"
// A core that lists this answers `terminal.read`.
export const TERMINAL_READ = "terminal-read"
// A core that lists this answers a refused change of a skill or an MCP server with an `error` that carries its `reqId`. An older core sends every client
// one without it, then `done`.
export const SETTINGS_REPLIES = "settings-replies"
// A core that lists this takes `push.register` from a paired device.
export const PUSH = "push"
// A core that lists `thread-load` answers `thread.load`. A core that lists `thread-pages` sends a thread in pages.
// A core that lists `send-client-id` echoes a client's `clientId` on `session.send` user items, queue entries, and `session.unsent`.
export const PROTOCOL_FEATURES = ["binary-pty", "remote-assets", "fs-browse", "remote-oauth", "core-control", TERMINAL_ANSWERS, "thread-load", "thread-pages", "send-client-id", REQUEST_DONE, PROJECT_MERGE, PROJECT_MODELS, FORK_SUBAGENT, PARTIAL_LAYOUTS, DELETE_RETITLES, PLAN_MODE, TERMINAL_READ, SETTINGS_REPLIES, PUSH] as const

export interface ProtocolRange {
  readonly min: number
  readonly max: number
}

export type Negotiation = { readonly ok: true; readonly protocol: number } | { readonly ok: false; readonly reason: string }

const validRange = ({ min, max }: ProtocolRange) => Number.isInteger(min) && Number.isInteger(max) && min > 0 && min <= max

export function negotiateProtocol(server: ProtocolRange, client: ProtocolRange): Negotiation {
  if (!validRange(server) || !validRange(client)) return { ok: false, reason: "Invalid protocol version range." }
  const protocol = Math.min(server.max, client.max)
  if (protocol >= server.min && protocol >= client.min) return { ok: true, protocol }
  if (client.max < server.min) return { ok: false, reason: `Comet app (protocol v${client.max}) is too old for the running core (requires v${server.min}+). Update Comet.` }
  return { ok: false, reason: `Comet app (requires protocol v${client.min}+) is newer than the running core (supports up to v${server.max}). Restart or update the core.` }
}

export const AGENTS = ["claude", "codex", "antigravity"] as const
export type AgentId = (typeof AGENTS)[number]

export const DEFAULT_AGENT: AgentId = "claude"

export type ContextCategoryKind = "used" | "buffer" | "free" | "deferred"

export interface ContextCategory {
  readonly id?: string
  readonly name: string
  readonly tokens: number
  readonly kind: ContextCategoryKind
}

// `inputTokens` is total input (including cached reads and cache writes), so cache hit rate is
// `cachedInputTokens / inputTokens`. `reasoningTokens` is a subset of `outputTokens`.
export interface ContextTokenBreakdown {
  readonly inputTokens: number
  readonly cachedInputTokens?: number
  readonly cacheWriteTokens?: number
  readonly outputTokens: number
  readonly reasoningTokens?: number
  readonly costUsd?: number
}

export interface ContextReading {
  readonly percent: number
  readonly tokens: number
  readonly maxTokens: number
  readonly model?: string
  readonly categories?: readonly ContextCategory[]
  readonly autoCompactThreshold?: number
  readonly autoCompactEnabled?: boolean
  readonly last?: ContextTokenBreakdown
  readonly total?: ContextTokenBreakdown
}

export interface TextEdit {
  readonly before: string
  readonly after: string
}

export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_MESSAGE_IMAGE_BYTES = 12 * 1024 * 1024

export const FOLLOW_UPS = ["steer", "queue"] as const
export type FollowUp = (typeof FOLLOW_UPS)[number]

export const followUpFor = (text: string, chosen: FollowUp): FollowUp => (isSlashCommand(text) ? "queue" : chosen)

export const isSlashCommand = (text: string): boolean => /^\s*\/[^\s/]*(\s|$)/.test(text)

export const isCompactCommand = (text: string): boolean => /^\s*\/compact(?:\s|$)/i.test(text)

export interface QueuedMessage {
  readonly id: string
  readonly text: string
  readonly images?: readonly ImageAttachment[]
  /** Comet sends the message: a delegated task's report, or the notice that it asked a question. `text` is its short line, and it cannot be edited. */
  readonly task?: true
  readonly clientId?: string
}

export interface ImageAttachment {
  readonly mediaType: (typeof IMAGE_TYPES)[number]
  readonly data: string
}

/** What a call of `open_file` or `open_diff` opens. `file.show` and `review.show` reach only the clients connected at that moment. */
export type Opened =
  | { readonly kind: "file"; readonly path: string; readonly line?: number }
  | { readonly kind: "review"; readonly scope: ReviewScope; readonly path?: string }

/** Why a reply was cut. `interrupted` stands alone if the core cannot say, as on a reply an older core saved. */
export type InterruptedReason = "steered" | "stopped" | "failed"

export type ThreadItem =
  | {
      readonly type: "user"
      readonly id: string
      readonly text: string
      readonly images?: readonly ImageAttachment[]
      readonly at?: number
      readonly steered?: boolean
      readonly waiting?: boolean
      readonly selfStarted?: boolean
      /** As on a queued message. The user did not write it, but it starts a turn as theirs do. */
      readonly task?: true
      readonly clientId?: string
    }
  | { readonly type: "text"; readonly id: string; readonly text: string; readonly done: boolean; readonly at?: number; readonly interrupted?: boolean; readonly interruptedReason?: InterruptedReason }
  | { readonly type: "thinking"; readonly id: string; readonly text?: string; readonly kind: StepKind; readonly label: string }
  | {
      readonly type: "tool"
      readonly id: string
      readonly name: string
      readonly summary: string
      readonly file?: string
      readonly edits?: readonly TextEdit[]
      readonly result?: { readonly output: string; readonly isError: boolean; readonly stopped?: boolean }
      readonly kind: StepKind
      readonly label: string
      readonly opened?: Opened
    }
  | {
      readonly type: "permission"
      readonly id: string
      readonly requestId: string
      readonly tool: string
      readonly kind: PermissionKind
      readonly detail: string
      readonly reason?: string
      readonly allowSession: boolean
      readonly answered?: boolean
    }
  | { readonly type: "question"; readonly id: string; readonly requestId: string; readonly questions: readonly Question[]; readonly answered?: boolean }
  | {
      readonly type: "compaction"
      readonly id: string
      readonly status: "running" | "done" | "failed" | "stopped"
      readonly preTokens?: number
      readonly postTokens?: number
      readonly error?: string
    }
  | { readonly type: "result"; readonly id: string; readonly durationMs: number; readonly isError: boolean; readonly stopped?: boolean; readonly output?: unknown }
  | { readonly type: "error"; readonly id: string; readonly message: string }
  | { readonly type: "notice"; readonly id: string; readonly text: string; readonly warning: boolean; readonly stopsTurn?: boolean }
  | { readonly type: "changes"; readonly id: string; readonly files: readonly ChangedFile[] }
  | { readonly type: "visual"; readonly id: string; readonly title?: string; readonly parts: readonly VisualPart[] }
  | { readonly type: "handoff"; readonly id: string; readonly from: HandoffEnd; readonly to: HandoffEnd }

export interface HandoffEnd {
  readonly agent: AgentId
  readonly model?: string
}

export type VisualPart = { readonly type: "markdown"; readonly text: string } | { readonly type: "actions"; readonly options: readonly string[] }

export type PermissionKind = "command" | "file-change" | "file-read" | "permission"

export type PermissionAnswer = "allow" | "allow-session" | "decline" | "cancel"

export interface Question {
  readonly id?: string
  readonly header: string
  readonly question: string
  readonly options: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect: boolean
}

export type Step = Extract<ThreadItem, { type: "thinking" | "tool" }>

export type StepKind = "thought" | "command" | "edit" | "read" | "search" | "web" | "other"

export const isStep = (item: ThreadItem): item is Step => item.type === "thinking" || item.type === "tool"

export interface ItemRow {
  readonly type: "item"
  readonly id: string
}

/** Steps in a row. A group that is not live has two or more, since a single finished step is an `ItemRow`. */
export interface StepGroup {
  readonly type: "group"
  readonly id: string
  readonly steps: readonly string[]
  readonly live: boolean
  readonly summary: string
  /** What its tools do, or `other` if they differ. A group with no tool is a `thought`. An older core leaves it out. */
  readonly kind?: StepKind
}

export type ThreadRow =
  | ItemRow
  | StepGroup
  | { readonly type: "fold"; readonly id: string; readonly rows: readonly (ItemRow | StepGroup)[]; readonly durationMs?: number; readonly stopped: boolean }
  | { readonly type: "working"; readonly id: string; readonly since?: number }

export type ThreadEvent =
  | { readonly kind: "item"; readonly item: ThreadItem }
  | { readonly kind: "text.delta"; readonly id: string; readonly delta: string }
  | { readonly kind: "thought.delta"; readonly id: string; readonly delta: string; readonly label?: string }
  | { readonly kind: "items.remove"; readonly ids: readonly string[] }
  /** `canStop` says whether a turn or a delegated task runs. An older core leaves it out. */
  | { readonly kind: "status"; readonly busy: boolean; readonly canStop?: boolean }
  | { readonly kind: "init"; readonly model: string }
  | { readonly kind: "context"; readonly reading: ContextReading | null }
  | { readonly kind: "subagent"; readonly subagent: Subagent }
  | { readonly kind: "subagent.meta"; readonly subagent: SubagentMeta }
  | { readonly kind: "subagent.items"; readonly id: string; readonly items: readonly ThreadItem[]; readonly toolUses?: number }
  | { readonly kind: "subagent.items.remove"; readonly id: string; readonly ids: readonly string[] }
  /** These subagents leave this turn's list. */
  | { readonly kind: "subagents.drop"; readonly ids: readonly string[] }
  /** The saved record of the thread, newest first: the delegated tasks of every tree that ended before this turn. It replaces the one before. A tree that goes on leaves it, and each of its tasks comes back as a `subagent`. */
  | { readonly kind: "subagents.earlier"; readonly subagents: readonly EarlierSubagent[] }
  | { readonly kind: "background"; readonly tasks: readonly BackgroundTask[] }
  | { readonly kind: "stopping"; readonly since: number; readonly unresponsive: boolean }
  | { readonly kind: "retry"; readonly attempt: number; readonly maxRetries?: number; readonly delayMs: number; readonly error: string }

export interface BackgroundTask {
  readonly id: string
  readonly label: string
  readonly startedAt: number
  /** False if its agent cannot end one command. Absent means that `tasks.stop` stops it. */
  readonly canStop?: boolean
}

export interface Subagent {
  readonly id: string
  /** The subagent that started it. Absent for one the thread started. */
  readonly parentId?: string
  readonly description: string
  readonly type?: string
  readonly agent?: AgentId
  readonly model?: string
  readonly effort?: Effort
  readonly role?: string
  /** `dir` and `branch` are set only when the task works in a worktree of its own. */
  readonly dir?: string
  readonly branch?: string
  readonly status: "running" | "completed" | "failed" | "stopped"
  /** Set while it waits for the user: the words of its question, or the tool it asks to run. */
  readonly asks?: string
  readonly background: boolean
  readonly startedAt: number
  readonly endedAt?: number
  readonly summary?: string
  readonly toolUses: number
  readonly prompt?: string
  readonly items: readonly ThreadItem[]
}

export type SubagentMeta = Omit<Subagent, "items">
/** A task in the record of earlier turns. `subagent.load` gets the whole of it. */
export type EarlierSubagent = Omit<SubagentMeta, "prompt">

export interface Space {
  readonly name: string
  readonly root: string
  readonly branch: string
  readonly worktree?: { readonly main: string }
  readonly upstream?: { readonly ahead: number; readonly behind: number }
  readonly changes?: { readonly files: number; readonly additions: number; readonly deletions: number }
  readonly pr?: {
    readonly number: number
    readonly title: string
    readonly url: string
    readonly state: "OPEN" | "CLOSED" | "MERGED"
    readonly draft: boolean
    readonly checks: { readonly passed: number; readonly failed: number; readonly pending: number }
  }
}

export const REVIEW_SCOPES = ["thread", "git", "branch", "turn"] as const
export type ReviewScope = (typeof REVIEW_SCOPES)[number]

export type ChangedFile = Omit<FileChange, "patch">

export interface FileChange {
  readonly path: string
  readonly status: "added" | "modified" | "deleted" | "renamed"
  readonly additions: number
  readonly deletions: number
  readonly patch: string
}

export interface UsageWindow {
  readonly id: string
  readonly label: string
  readonly percent: number
  readonly resetsAt?: string
}

export interface PlanUsage {
  readonly windows: readonly [UsageWindow, ...UsageWindow[]]
}

export const DEFAULT_MODEL = "default"

export type Effort = string

// From the narrowest to the widest.
export const PERMISSION_MODES = ["plan", "default", "acceptEdits", "auto", "bypassPermissions"] as const
export type PermissionMode = (typeof PERMISSION_MODES)[number]
/** What every client and the core call each mode. The Mac and iOS tests compare their own copies with it. */
export const PERMISSION_NAMES: Readonly<Record<PermissionMode, string>> = { plan: "Plan", default: "Supervised", acceptEdits: "Auto-accept edits", auto: "Auto", bypassPermissions: "Full access" }

export interface RunSettings {
  readonly agent: AgentId
  readonly model: string
  readonly effort?: Effort
  /** Absent when no speed is picked, so the model's `defaultFast` applies. False is Standard. */
  readonly fast?: boolean
  readonly permissionMode: PermissionMode
}

export interface ModelOption {
  readonly value: string
  readonly label: string
  readonly description: string
  readonly runs?: string
  readonly efforts: readonly Effort[]
  readonly defaultEffort?: Effort
  readonly fast: boolean
  /** This model runs in Fast mode when no speed is picked. */
  readonly defaultFast?: boolean
  readonly permissionModes: readonly PermissionMode[]
  readonly older?: boolean
}

export const AGENT_FEATURES = ["steer", "rewind", "live-rewind", "restore-files", "native-restore-files", "fork", "rename", "delete", "compact-idle", "sign-in", "install", "mcp", "slash-commands", "structured-output", "background-wake", "stop-subagents"] as const
export type AgentFeature = (typeof AGENT_FEATURES)[number]

export interface AgentVersion {
  readonly installed?: string
  readonly latest?: string
  readonly updateAvailable: boolean
  readonly updatable: boolean
}

export interface AgentAccount {
  readonly email?: string
  readonly organization?: string
  readonly plan?: string
  readonly method?: string
}

export interface AgentInfo {
  readonly id: AgentId
  readonly name: string
  readonly state: "checking" | "ready" | "missing" | "signed-out" | "installing" | "signing-in" | "updating"
  readonly problem?: string
  readonly version?: AgentVersion
  readonly account?: AgentAccount
  readonly models: readonly ModelOption[]
  readonly features: readonly AgentFeature[]
  readonly usage?: PlanUsage
  readonly usageProblem?: string
  readonly signInLink?: string
}

export interface AgentPatch {
  readonly id: AgentId
  readonly name?: string
  readonly state?: AgentInfo["state"]
  readonly problem?: string | null
  readonly version?: AgentVersion | null
  readonly account?: AgentAccount | null
  readonly models?: readonly ModelOption[]
  readonly features?: readonly AgentFeature[]
  readonly usage?: PlanUsage | null
  readonly usageProblem?: string | null
  readonly signInLink?: string | null
}

export interface ThreadPullRequest {
  readonly number: number
  readonly title: string
  readonly url: string
}

export interface ThreadSummary {
  readonly id: string
  readonly agent: AgentId
  readonly title: string
  readonly branch?: string
  readonly pr?: ThreadPullRequest
  readonly updatedAt: number
  readonly project: string
  readonly forkedFrom?: string
  /** The agent the source runs on. An older core leaves it out. */
  readonly forkedFromAgent?: AgentId
}

export interface Worktree {
  readonly path: string
  readonly branch?: string
  readonly main: boolean
}

export interface WorktreeLosses {
  readonly uncommitted?: number
  readonly ignored: boolean
  readonly branch?: string
  readonly commits?: number
  readonly repos?: readonly string[]
}

export const THEMES = ["dark", "light", "auto"] as const
export type ThemeChoice = (typeof THEMES)[number]

export const COLOR_THEMES = ["comet", "verdigris", "dracula"] as const
export type ColorTheme = (typeof COLOR_THEMES)[number]

export const FONT_SIZES = { min: 11, max: 20 } as const

// What a client's terminals draw with: "#rrggbb" colours, the 16 named ones first to last, the cell size in pixels,
// and whether its theme is dark.
export interface TerminalHost {
  readonly colors: { readonly foreground: string; readonly background: string; readonly palette: readonly string[] }
  readonly cell: { readonly width: number; readonly height: number }
  readonly dark: boolean
}

export interface AppearanceSettings {
  readonly theme: ThemeChoice
  readonly colorTheme: ColorTheme
  readonly fontSize: number
  readonly uiFont: string
  readonly codeFont: string
}

export interface AgentDefaults {
  readonly model: string
  readonly effort?: Effort
  readonly permissionMode: PermissionMode
}

export interface ThreadSettings {
  readonly agent: AgentId
  readonly followUp: FollowUp
  readonly compactIdle: boolean
}

export const PROJECT_COLORS = ["orange", "yellow", "cyan", "green", "red", "pink", "blue", "purple", "gray"] as const
export type ProjectColor = (typeof PROJECT_COLORS)[number]

export interface ProjectSettings {
  readonly name?: string
  readonly color?: ProjectColor
  readonly icon?: string
}

export type McpServerApproval =
  | {
      readonly fingerprint: string
      readonly kind: "command"
      readonly command: string
      readonly args?: readonly string[]
      readonly cwd?: string
      readonly env?: Readonly<Record<string, string>>
    }
  | {
      readonly fingerprint: string
      readonly kind: "url"
      readonly url: string
      readonly headers?: Readonly<Record<string, string>>
    }

/** `not-started`: the agent starts the server only inside a thread, so Comet cannot see it connect. */
export interface McpServer {
  readonly name: string
  readonly status: "connected" | "failed" | "needs-auth" | "pending" | "not-started" | "disabled"
  readonly scope?: string
  readonly ownProject: boolean
  readonly target?: string
  readonly tools: number
  readonly error?: string
  readonly toggleable: boolean
  readonly approval?: McpServerApproval
}

export interface Skill {
  readonly name: string
  readonly description: string
  readonly argumentHint?: string
  readonly builtin?: boolean
  readonly ownProject: boolean
  readonly group: string
  readonly path?: string
}

export interface CometSettings {
  readonly appearance: AppearanceSettings
  readonly threads: ThreadSettings
  readonly agents: Readonly<Record<AgentId, AgentDefaults>>
  readonly projects: Readonly<Record<string, ProjectSettings>>
}

export const DEFAULT_SETTINGS: CometSettings = {
  appearance: { theme: "dark", colorTheme: "comet", fontSize: 14, uiFont: "", codeFont: "" },
  threads: { agent: DEFAULT_AGENT, followUp: "steer", compactIdle: false },
  agents: {
    claude: { model: DEFAULT_MODEL, permissionMode: "auto" },
    codex: { model: DEFAULT_MODEL, permissionMode: "auto" },
    antigravity: { model: DEFAULT_MODEL, permissionMode: "auto" },
  },
  projects: {},
}

export interface SettingsChange {
  readonly appearance?: Partial<AppearanceSettings>
  readonly threads?: Partial<ThreadSettings>
  readonly agent?: { readonly id: AgentId; readonly defaults: Partial<Omit<AgentDefaults, "effort">> & { readonly effort?: Effort | null } }
  // `merge` changes only the fields it names, and null clears one. `settings` replaces them all.
  readonly project?: { readonly dir: string } & ({ readonly settings: ProjectSettings } | { readonly merge: { readonly [K in keyof ProjectSettings]: ProjectSettings[K] | null } })
}

export interface SpaceCommand {
  readonly id: string
  readonly name: string
  readonly command: string
  readonly group?: string
}

export type CommandRun =
  | { readonly state: "idle" }
  | { readonly state: "running" }
  | { readonly state: "exited" }
  | { readonly state: "failed"; readonly code: number }

export interface CommandProcess {
  readonly id?: string
  readonly name: string
  readonly command: string
}

export interface CommandInfo extends SpaceCommand {
  readonly run: CommandRun
  readonly terminal: string
}

export interface CommandSource {
  readonly name: string
  readonly commands: readonly { readonly name: string; readonly command: string }[]
}

export interface ProjectParts {
  readonly space: Space | null
  readonly commands: readonly CommandInfo[]
  readonly commandSources: readonly CommandSource[]
  readonly threads: readonly ThreadSummary[]
  readonly worktrees: readonly Worktree[]
  readonly icons: readonly string[]
  readonly skills: Readonly<Partial<Record<AgentId, readonly Skill[] | null>>>
  readonly plugins: PluginContributions
  /** Only an agent whose models run by a project's own config is here. Null means its own list stands. */
  readonly models: Readonly<Partial<Record<AgentId, readonly ModelOption[] | null>>>
}
export type ProjectPart = keyof ProjectParts

export interface ProjectSetup {
  readonly project: string
  readonly id: string
  readonly title: string
  /** The id of the sidebar its tab shows, so a client can tell which open tab has it. */
  readonly sidebar?: string
}

export interface PluginContributions {
  readonly panels: readonly { readonly id: string; readonly title: string }[]
  readonly setups: readonly { readonly id: string; readonly title: string }[]
  readonly commands: readonly { readonly id: string; readonly title: string; readonly input?: string }[]
}

export type PanelParams = Readonly<Record<string, string | number | boolean | null>>

export function panelInstanceId(panel: string, params: PanelParams = {}): string {
  const keys = Object.keys(params).sort()
  return keys.length ? `${panel}?${keys.map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(JSON.stringify(params[key]))}`).join("&")}` : panel
}

export interface PluginLayout {
  readonly sidebar?: string
  readonly panels: readonly { readonly panel: string; readonly params: PanelParams }[]
  readonly hiddenCards: readonly string[]
}

export const PLUGIN_NAME = /^[a-z0-9][a-z0-9_-]*$/

export const contributionId = (plugin: string, name: string) => `${plugin}.${name}`

export function splitContributionId(id: string): { readonly plugin: string; readonly name: string } {
  const dot = id.indexOf(".")
  if (dot < 1) throw new Error(`Plugin views are named <plugin>.<name>, not ${id}.`)
  return { plugin: id.slice(0, dot), name: id.slice(dot + 1) }
}

export interface DrawnView {
  readonly id: string
  readonly title: string
  readonly plugin: string
  readonly root: number
}

export interface TabLayout {
  readonly sidebar?: DrawnView
  readonly panels: readonly DrawnView[]
  readonly cards: readonly DrawnView[]
  /** The tab's sidebar and panels whose plugin is not ready yet, by id. A later layout has them. */
  readonly lateSidebar?: string
  readonly latePanels?: readonly string[]
}

export interface TerminalInfo {
  readonly id: string
  readonly title: string
  readonly command?: boolean
}

export interface FileTabInfo {
  readonly id: string
  readonly path: string
  readonly line?: number
}

// A tab of the pane's browser. A new one has an empty address.
export interface PageTabInfo {
  readonly id: string
  readonly url: string
}

export interface FileView {
  readonly path: string
  readonly text?: string
  readonly binary?: boolean
  readonly image?: boolean
  readonly missing?: boolean
  readonly truncated?: boolean
  readonly mediaType?: string
  readonly data?: string
  readonly stamp?: string
  readonly unchanged?: boolean
}

export type AssetKind = "project-icon" | "image"

export interface TabInfo extends RunSettings {
  readonly id: string
  readonly title: string
  readonly project: string
  readonly terminals: readonly TerminalInfo[]
  readonly files?: readonly FileTabInfo[]
  readonly pages?: readonly PageTabInfo[]
  // The pane's tabs in order, by id: `review`, and the ids of terminals, files, pages and plugin panels. One not listed goes last.
  readonly panelTabs?: readonly string[]
  readonly panelActive?: string
  readonly reviewScope?: ReviewScope
  readonly panelOpen?: boolean
}

export type UiValue = string | number | boolean | null | undefined | { readonly handler: number } | readonly UiValue[] | { readonly [key: string]: UiValue }

export const ROOT_NODE = "root"
export const TEXT_NODE = "#text"

export type Tint = "neutral" | "blue" | "green" | "orange" | "red" | "purple"

export type ButtonVariant = "primary" | "secondary" | "ghost"

export interface MessageData {
  readonly id: string
  readonly text: string
  readonly author?: string
  readonly at?: number
  readonly kind?: "message" | "note" | "activity"
  readonly incoming?: boolean
}

export interface DiffSection {
  readonly label?: string
  readonly title: string
  readonly note?: string
  readonly patch: string
}

export interface UiPrimitives {
  stack: { direction?: "row" | "column"; gap?: number; grow?: boolean }
  text: { tone?: "normal" | "muted" | "strong" }
  list: {}
  item: {
    title: string
    subtitle?: string
    detail?: string
    badge?: { text: string; tint?: Tint }
    icon?: IconName
    image?: string
    href?: string
    selected?: boolean
    onSelect?: () => void
  }
  button: { label: string; variant?: ButtonVariant; disabled?: boolean; onClick: () => void }
  textinput: { value: string; placeholder?: string; multiline?: boolean; onInput: (value: string) => void; /** Enter, or ⌘Enter in a multiline field. */ onSubmit?: () => void }
  messages: { items: readonly MessageData[] }
  markdown: { text: string }
  diff: { patch?: string; sections?: readonly DiffSection[] }
}
export type UiPrimitive = keyof UiPrimitives

export type UiOp =
  | { readonly op: "create"; readonly id: number; readonly type: string }
  | { readonly op: "text"; readonly id: number; readonly text: string }
  | { readonly op: "set"; readonly id: number; readonly key: string; readonly value: UiValue }
  | { readonly op: "insert"; readonly parent: number; readonly id: number; readonly before?: number }
  | { readonly op: "remove"; readonly parent: number; readonly id: number }

export interface UiNode {
  readonly type: string
  props: Record<string, UiValue>
  children: number[]
  text?: string
  parent?: number
}

export function applyOps(nodes: Record<number, UiNode>, ops: readonly UiOp[]) {
  const detach = (id: number) => {
    const node = nodes[id]
    const parent = node?.parent === undefined ? undefined : nodes[node.parent]
    if (parent) parent.children = parent.children.filter((child) => child !== id)
    if (node) node.parent = undefined
  }
  const drop = (id: number) => {
    for (const child of nodes[id]?.children ?? []) drop(child)
    delete nodes[id]
  }
  const removed: number[] = []
  for (const op of ops) {
    if (op.op === "create") nodes[op.id] = { type: op.type, props: {}, children: [] }
    else if (op.op === "text") {
      const node = nodes[op.id]
      if (node) node.text = op.text
      else nodes[op.id] = { type: TEXT_NODE, props: {}, children: [], text: op.text }
    } else if (op.op === "set") {
      const node = nodes[op.id]
      if (node) node.props[op.key] = op.value
    } else if (op.op === "insert") {
      const parent = nodes[op.parent]
      const node = nodes[op.id]
      if (!parent || !node) continue
      detach(op.id)
      const at = op.before === undefined ? -1 : parent.children.indexOf(op.before)
      if (at < 0) parent.children.push(op.id)
      else parent.children.splice(at, 0, op.id)
      node.parent = op.parent
    } else if (op.op === "remove") {
      detach(op.id)
      removed.push(op.id)
    }
  }
  for (const id of removed) if (nodes[id] && nodes[id].parent === undefined) drop(id)
}

export interface FsEntry {
  readonly name: string
  readonly path: string
  readonly git?: boolean
  readonly hidden?: boolean
}

export type ClientMessage =
  | { readonly type: "hello"; readonly protocol: number; readonly minProtocol: number; readonly appVersion: string; readonly features?: readonly string[] }
  | { readonly type: "settings.update"; readonly change: SettingsChange; readonly reqId?: string }
  | { readonly type: "project.get"; readonly project: string; readonly part: ProjectPart; readonly reqId?: string }
  | { readonly type: "mcp.get"; readonly project: string; readonly agent: AgentId }
  | { readonly type: "mcp.toggle"; readonly project: string; readonly agent: AgentId; readonly name: string; readonly enabled: boolean; readonly fingerprint?: string }
  | { readonly type: "agents.get" }
  | { readonly type: "usage.get" }
  | { readonly type: "agent.update"; readonly agent: AgentId }
  | { readonly type: "agent.install"; readonly agent: AgentId }
  | { readonly type: "agent.signIn"; readonly agent: AgentId }
  | { readonly type: "agent.cancel"; readonly agent: AgentId }
  // A client that asks for each history gets the thread with `thread.load`. A thread the core cannot read answers the
  // asking client alone, with an `error` that carries the `reqId`.
  | { readonly type: "thread.resume"; readonly tabId: string; readonly agent: AgentId; readonly threadId: string; readonly reqId?: string }
  | { readonly type: "terminal.open"; readonly id: string; readonly cols: number; readonly rows: number }
  | { readonly type: "terminal.resize"; readonly id: string; readonly cols: number; readonly rows: number }
  | ({ readonly type: "terminal.host" } & TerminalHost)
  | { readonly type: "terminal.clear"; readonly id: string }
  // Reads a terminal without opening it, so its size, its views and its program notice nothing. `rev` is the last one the core sent.
  | { readonly type: "terminal.read"; readonly id: string; readonly rev?: number; readonly reqId?: string }
  | { readonly type: "commands.save"; readonly project: string; readonly name: string; readonly processes: readonly CommandProcess[]; readonly replacing: readonly string[]; readonly reqId?: string }
  | { readonly type: "commands.remove"; readonly project: string; readonly ids: readonly string[]; readonly reqId?: string }
  | { readonly type: "commands.run"; readonly project: string; readonly ids: readonly string[] }
  | { readonly type: "commands.stop"; readonly project: string; readonly ids: readonly string[] }
  | { readonly type: "review.get"; readonly tabId: string; readonly scope: ReviewScope; readonly rev?: string; readonly reqId?: string }
  | { readonly type: "tab.reopen" }
  | { readonly type: "tabs.save"; readonly tabs: readonly TabInfo[]; readonly active?: string }
  // Sends one tab's history to the asking client alone, once per connection and resume, and leaves the shared active tab as it is.
  // With `turns`, the history holds only the items of the last turns, and every row. Its `older` asks for the rest.
  | { readonly type: "thread.load"; readonly tabId: string; readonly turns?: number }
  // Answered with `session.older`, to the asking client alone. `before` is an `older` the core sent.
  | { readonly type: "thread.older"; readonly tabId: string; readonly before: string; readonly reqId?: string }
  | { readonly type: "window.focus"; readonly focused: boolean }
  | { readonly type: "file.open"; readonly project: string; readonly path: string; readonly line?: number }
  | { readonly type: "file.find"; readonly project: string; readonly path: string; readonly reqId?: string }
  | { readonly type: "file.read"; readonly project: string; readonly path: string; readonly stamp?: string; readonly reqId?: string }
  /** `raster` is for a client that cannot draw an SVG. The core then sends one as a PNG, when it can draw it. */
  | { readonly type: "asset.get"; readonly key: string; readonly kind: AssetKind; readonly project?: string; readonly path: string; readonly raster?: boolean; readonly reqId?: string }
  /** Lists the folders inside a folder on the core's machine. No path means the home folder. */
  | { readonly type: "fs.list"; readonly path?: string; readonly includeHidden?: boolean; readonly reqId?: string }
  | { readonly type: "file.check"; readonly project?: string; readonly path: string; readonly reqId?: string }
  /** Reads and deletes the prompt that `comet "<prompt>"` left in `~/.comet/launch/<id>.txt`. */
  | { readonly type: "launch.consume"; readonly id: string; readonly dir: string; readonly reqId?: string }
  | { readonly type: "core.status" }
  /** With `whenIdle`, the core waits for running turns to end before it stops. With `restart`, clients reconnect instead of staying stopped. */
  | { readonly type: "core.stop"; readonly whenIdle?: boolean; readonly restart?: boolean }
  | { readonly type: "session.send"; readonly tabId: string; readonly text: string; readonly images?: readonly ImageAttachment[]; readonly followUp?: FollowUp; readonly newWorktree?: boolean; readonly clientId?: string }
  | { readonly type: "queue.send"; readonly tabId: string; readonly id: string }
  | { readonly type: "queue.remove"; readonly tabId: string; readonly id: string }
  | { readonly type: "queue.resume"; readonly tabId: string }
  // Answered with `files.listed`. `stamp` is the one of the list the client holds.
  | { readonly type: "files.list"; readonly project: string; readonly stamp?: string; readonly reqId?: string }
  | { readonly type: "files.search"; readonly project: string; readonly query: string; readonly reqId?: string }
  | { readonly type: "session.interrupt"; readonly tabId: string }
  | { readonly type: "session.forceStop"; readonly tabId: string }
  | { readonly type: "branch.restore"; readonly tabId: string }
  | { readonly type: "tab.move"; readonly tabId: string; readonly project: string }
  | { readonly type: "worktree.check"; readonly tabId: string; readonly reqId?: string }
  | { readonly type: "worktree.remove"; readonly tabId: string; readonly reqId?: string }
  | { readonly type: "tasks.stop"; readonly tabId: string; readonly ids: readonly string[] }
  // Answered with `subagent.loaded`, to the asking client alone. `id` is a delegated task under the tab's thread.
  | { readonly type: "subagent.load"; readonly tabId: string; readonly id: string; readonly reqId?: string }
  | { readonly type: "setups.get"; readonly project: string; readonly reqId?: string }
  | { readonly type: "cancel"; readonly reqId: string }
  | { readonly type: "thread.clear"; readonly tabId: string }
  | { readonly type: "thread.rename"; readonly tabId: string; readonly title: string }
  | { readonly type: "thread.fork"; readonly tabId: string; readonly messageId?: string; /** Forks the whole thread of this delegated task instead. */ readonly subagentId?: string }
  | { readonly type: "thread.rewind"; readonly tabId: string; readonly messageId: string; readonly restoreFiles: boolean }
  /** `sessionId` names the thread the user was asked about. The core refuses if the tab shows another one by then. */
  | { readonly type: "thread.delete"; readonly tabId: string; readonly sessionId?: string }
  | { readonly type: "permission.answer"; readonly tabId: string; readonly requestId: string; readonly answer: PermissionAnswer }
  | { readonly type: "question.answer"; readonly tabId: string; readonly requestId: string; readonly answers?: Readonly<Record<string, string>> }
  | { readonly type: "layout.get"; readonly tabId: string }
  /** The plugin views this client shows, all in one tab. Without it, a client shows what the active tab does while it has focus. */
  | { readonly type: "layout.visible"; readonly tabId?: string; readonly views?: readonly string[] }
  | { readonly type: "panel.open"; readonly tabId: string; readonly panel: string; readonly params?: PanelParams }
  | { readonly type: "panel.close"; readonly tabId: string; readonly id: string }
  | { readonly type: "setup.open"; readonly tabId: string; readonly setup: string }
  | { readonly type: "plugin.command"; readonly tabId: string; readonly command: string; readonly input?: string }
  | { readonly type: "plugin.event"; readonly plugin: string; readonly handler: number; readonly args: readonly UiValue[] }
  | { readonly type: "plugins.reload" }
  | { readonly type: "plugins.get" }
  | { readonly type: "plugin.add"; readonly source: string; readonly reqId?: string }
  | { readonly type: "plugin.remove"; readonly name: string; readonly reqId?: string }
  | { readonly type: "plugins.update"; readonly names?: readonly string[]; readonly reqId?: string }
  | { readonly type: "plugin.toggle"; readonly name: string; readonly on: boolean; readonly project?: string; readonly reqId?: string }
  | { readonly type: "plugin.setting"; readonly name: string; readonly key: string; readonly value: PluginSettingValue; readonly reqId?: string }
  | { readonly type: "skills.get" }
  /** A repo as `owner/repo` or a URL. `owner/repo@skill` installs one skill of it. */
  | { readonly type: "skill.add"; readonly source: string; readonly reqId?: string }
  | { readonly type: "skill.link"; readonly name: string; readonly source: string; readonly agent: AgentId; readonly reqId?: string }
  | { readonly type: "skill.remove"; readonly names: readonly string[]; readonly reqId?: string }
  /** Updates the skills from one source, or all without one. */
  | { readonly type: "skills.update"; readonly source?: string; readonly reqId?: string }
  | { readonly type: "mcp.servers.get" }
  /** Adds a server, or changes the one named `previous`. The core answers with `mcp.server.saved`. */
  | { readonly type: "mcp.server.save"; readonly previous?: string; readonly name: string; readonly form: McpServerForm; readonly reqId?: string }
  | { readonly type: "mcp.server.remove"; readonly name: string; readonly reqId?: string }
  | { readonly type: "mcp.server.enable"; readonly name: string; readonly enabled: boolean; readonly reqId?: string }
  /** With `redirectUri`, the client opens the browser and catches the answer, then sends `mcp.server.signInComplete`. */
  | { readonly type: "mcp.server.signIn"; readonly name: string; readonly redirectUri?: string }
  | { readonly type: "mcp.server.signInComplete"; readonly name: string; readonly state: string; readonly code?: string; readonly error?: string }
  | { readonly type: "mcp.server.signOut"; readonly name: string; readonly reqId?: string }
  /** Starts a server that no thread has started, so Settings can list its tools. Tries a failed one again at once. */
  | { readonly type: "mcp.server.start"; readonly name: string; readonly reqId?: string }
  /** Stops waiting for a sign-in to finish in the browser. */
  | { readonly type: "mcp.server.cancel"; readonly name: string; readonly reqId?: string }
  | { readonly type: "devices.get"; readonly reqId?: string }
  | { readonly type: "devices.toggle"; readonly enabled: boolean }
  | { readonly type: "devices.awake"; readonly stayAwakePluggedIn: boolean }
  | { readonly type: "devices.pair.start" }
  | { readonly type: "devices.pair.cancel" }
  | { readonly type: "devices.pair.approve"; readonly id: string; readonly name?: string }
  | { readonly type: "devices.pair.decline"; readonly id: string }
  | { readonly type: "devices.rename"; readonly id: string; readonly name: string }
  | { readonly type: "devices.remove"; readonly id: string }
  /** Only from a paired device, and about that device. No `push` turns its notifications off. */
  | { readonly type: "push.register"; readonly push?: PushRegistration }

export interface QrMatrix {
  readonly size: number
  /** Row-major `size * size` string of `'1'` (dark) and `'0'` (light) modules. */
  readonly modules: string
}

export interface ApprovedDevice {
  readonly id: string; readonly name: string; readonly tailscaleNode?: string; readonly tailscaleUser?: string
  readonly addedAt: number; readonly lastSeenAt?: number; readonly connected: boolean
}

export interface PushRegistration {
  /** The device token from APNs, in hex. */
  readonly token: string
  /** The 32 bytes that encrypt the text of a notification, in base64. */
  readonly key: string
  /** Also tell the device when a turn finishes. */
  readonly finished: boolean
  readonly phone: boolean
}

export interface PendingPairRequest {
  readonly id: string; readonly name: string; readonly confirmCode: string; readonly tailscaleNode?: string
  readonly tailscaleUser?: string; readonly remoteAddress: string; readonly expiresAt: number
}

export interface PairingWindow {
  readonly code: string; readonly uri: string; readonly qr: QrMatrix; readonly expiresAt: number; readonly pending?: PendingPairRequest
}

export interface TailscaleStatus { readonly available: boolean; readonly dnsName?: string; readonly ips: readonly string[]; readonly error?: string }

export interface DevicesState {
  readonly enabled: boolean; readonly stayAwakePluggedIn: boolean; readonly listening: boolean; readonly port: number
  readonly addresses: readonly string[]; readonly tailscale: TailscaleStatus; readonly devices: readonly ApprovedDevice[]
  readonly pairing?: PairingWindow; readonly error?: string
}

export type RemoteServerMessage =
  | { readonly type: "remote.challenge"; readonly nonce: string; readonly serverId: string; readonly hostname: string }
  | { readonly type: "remote.pair.pending"; readonly confirmCode: string; readonly expiresAt: number }
  | { readonly type: "remote.ready"; readonly deviceId: string; readonly deviceName: string }
  | { readonly type: "remote.rejected"; readonly reason: string }

export type RemoteClientMessage =
  | { readonly type: "remote.auth"; readonly deviceId: string; readonly publicKey: string; readonly signature: string }
  | { readonly type: "remote.pair"; readonly pairingCode: string; readonly name: string; readonly publicKey: string; readonly signature: string }

export const PLUGIN_SETTING_TYPES = ["string", "text", "boolean", "select"] as const

export type PluginSetting = { readonly key: string; readonly title: string; readonly description?: string; readonly required?: boolean } & (
  | { readonly type: "string" | "text"; readonly default?: string }
  | { readonly type: "boolean"; readonly default?: boolean }
  | { readonly type: "select"; readonly options: readonly string[]; readonly default?: string }
)

export type PluginSettingValue = string | boolean

/** A skill in the user's global skill folders, as Settings lists it. */
export interface SkillListing {
  readonly name: string
  readonly description: string
  /** The repo it was installed from, such as "emilkowalski/skills". Absent for a skill made by hand. */
  readonly source?: string
  readonly path: string
  readonly agents: readonly AgentId[]
}

/** One MCP server as Settings edits it. `command` is the whole command line. `env` holds one `KEY=value` a line, and `headers` one `Name: value` a line. */
export type McpServerForm =
  | { readonly kind: "command"; readonly command: string; readonly env: string }
  | { readonly kind: "url"; readonly url: string; readonly headers: string }

/** `description` is the first line of the tool's description. */
export interface McpToolSummary {
  readonly name: string
  readonly description: string
}

/** A server in `~/.comet/mcp.json`, as Settings lists it. */
export interface McpServerListing {
  readonly name: string
  readonly form: McpServerForm
  readonly target: string
  readonly enabled: boolean
  /** `not-started` is a command that nothing has started yet. Settings starts a server at a URL by itself, and a command only on `mcp.server.start`. */
  readonly status: McpServer["status"]
  /** Empty until the server connects. */
  readonly tools: readonly McpToolSummary[]
  readonly error?: string
  /** Comet holds a sign-in for the server's URL. */
  readonly signedIn: boolean
  readonly signingIn: boolean
  /** The page that finishes the sign-in, once Comet has it. */
  readonly signInLink?: string
}

export interface PluginListing {
  readonly name: string
  readonly kind: "installed" | "linked" | "local"
  readonly source?: string
  readonly title?: string
  readonly version?: string
  readonly description?: string
  readonly error?: string
  readonly update?: string
  readonly everywhere: boolean
  readonly projects: readonly string[]
  readonly settings: readonly PluginSetting[]
  readonly values: Readonly<Record<string, PluginSettingValue>>
  readonly missing: readonly string[]
}

/** A release of Comet that is newer than the running core and the app that gets it. `url` is its page. */
export interface CoreUpdate {
  readonly version: string
  readonly url: string
}

interface WelcomeVersions {
  readonly type: "welcome"
  readonly protocol: number
  readonly minProtocol: number
  readonly maxProtocol: number
  readonly coreVersion: string
}

export type Welcome =
  | (WelcomeVersions & { readonly ok: true; readonly features: readonly string[]; readonly home: string; readonly hostname: string; readonly uid?: number; readonly instance: string })
  | (WelcomeVersions & { readonly ok: false; readonly reason: string })

export type CoreMessage =
  | Welcome
  | { readonly type: "settings"; readonly settings: CometSettings }
  | { readonly type: "tabs"; readonly tabs: readonly TabInfo[]; readonly active?: string }
  | { readonly type: "recent"; readonly projects: readonly string[] }
  | { [K in ProjectPart]: { readonly type: "project"; readonly project: string; readonly part: K; readonly value: ProjectParts[K] } }[ProjectPart]
  | { readonly type: "agents"; readonly agents: readonly AgentInfo[] }
  | ({ readonly type: "agent.patch" } & AgentPatch)
  | { readonly type: "mcp"; readonly project: string; readonly agent: AgentId; readonly servers: readonly McpServer[] | null }
  // `dir` is the root of the checkout the changes are in, which the files' paths start from.
  | { readonly type: "review"; readonly tabId: string; readonly scope: ReviewScope; readonly dir: string; readonly files: readonly FileChange[]; readonly rev?: string; readonly unchanged?: boolean; readonly reqId?: string }
  | { readonly type: "setups"; readonly setups: readonly ProjectSetup[]; readonly reqId?: string }
  | { readonly type: "tab.reopened"; readonly tab: TabInfo; readonly index: number }
  | { readonly type: "queue"; readonly tabId: string; readonly messages: readonly QueuedMessage[]; readonly held: boolean }
  | { readonly type: "file"; readonly project: string; readonly path: string; readonly file: FileView; readonly reqId?: string }
  | { readonly type: "asset"; readonly key: string; readonly mediaType?: string; readonly data?: string; readonly missing?: boolean; readonly reqId?: string }
  | { readonly type: "fs.entries"; readonly path: string; readonly parent?: string; readonly home: string; readonly entries: readonly FsEntry[]; readonly error?: string; readonly reqId?: string }
  | { readonly type: "file.checked"; readonly project?: string; readonly path: string; readonly exists: boolean; readonly reqId?: string }
  | { readonly type: "core.status"; readonly pid: number; readonly version: string; readonly startedAt: number; readonly activeTurns: number; readonly clients: number; readonly draining: boolean; readonly update?: CoreUpdate }
  | { readonly type: "launch.consumed"; readonly dir: string; readonly prompt?: string; readonly error?: string; readonly reqId?: string }
  | { readonly type: "file.found"; readonly project: string; readonly path: string; readonly file: string; readonly reqId?: string }
  | { readonly type: "thread.branch"; readonly tabId: string; readonly branch?: string }
  | { readonly type: "session.unsent"; readonly tabId: string; readonly text: string; readonly images: readonly ImageAttachment[]; readonly newWorktree: boolean; readonly clientId?: string }
  | { readonly type: "worktree.waitEnded"; readonly tabId: string; readonly again: boolean }
  | ({ readonly type: "worktree.losses"; readonly tabId: string; readonly reqId?: string } & WorktreeLosses)
  | { readonly type: "worktree.removed"; readonly tabId: string }
  | { readonly type: "tab.moved"; readonly tabId: string; readonly project: string }
  // The folder the tab's thread moves to once its turn ends. No `project` means no move waits.
  | { readonly type: "tab.moving"; readonly tabId: string; readonly project?: string }
  // Every file of the project, by its path from the folder. With `unchanged`, `stamp` is the one the client sent and `paths` is empty.
  | { readonly type: "files.listed"; readonly project: string; readonly paths: readonly string[]; readonly stamp: string; readonly unchanged?: boolean; readonly reqId?: string }
  | { readonly type: "files.found"; readonly project: string; readonly query: string; readonly paths: readonly string[]; readonly reqId?: string }
  // `text` holds the last rows, with a "\n" between two. Its only codes are styles, `ESC [ 0 ; ... m`. Each replaces the
  // one before, and none goes past its row. With `unchanged`, `rev` is the one the client sent and `text` is empty.
  | { readonly type: "terminal.screen"; readonly id: string; readonly rev: number; readonly unchanged?: boolean; readonly cols: number; readonly rows: number; readonly running: boolean; readonly text: string; readonly reqId?: string }
  | { readonly type: "terminal.exit"; readonly id: string; readonly code: number; readonly killed: boolean; readonly stopped?: boolean }
  | { readonly type: "session.event"; readonly tabId: string; readonly event: ThreadEvent }
  | { readonly type: "session.rows"; readonly tabId: string; readonly rows: readonly ThreadRow[] }
  | { readonly type: "session.rows.patch"; readonly tabId: string; readonly from: number; readonly rows: readonly ThreadRow[] }
  // `older` is set when the core holds items above these. A client sends it back in `thread.older`.
  | { readonly type: "session.history"; readonly tabId: string; readonly items: readonly ThreadItem[]; readonly context?: ContextReading; readonly forkedFrom?: string; readonly forkedFromAgent?: AgentId; readonly rows?: readonly ThreadRow[]; readonly older?: string }
  // The items just above `before`, oldest first. Every field comes before `items`, so a client that cannot read the
  // frame still finds them in its head.
  | { readonly type: "session.older"; readonly tabId: string; readonly before: string; readonly older?: string; readonly items: readonly ThreadItem[] }
  | { readonly type: "subagent.loaded"; readonly tabId: string; readonly subagent: Subagent; readonly reqId?: string }
  | { readonly type: "plugin.ops"; readonly plugin: string; readonly ops: readonly UiOp[]; readonly reset?: boolean }
  | { readonly type: "layout"; readonly tabId: string; readonly layout: TabLayout }
  | { readonly type: "panel.show"; readonly tabId: string; readonly id: string }
  | { readonly type: "file.show"; readonly tabId: string; readonly path: string; readonly line?: number }
  | { readonly type: "review.show"; readonly tabId: string; readonly scope: ReviewScope; readonly path?: string }
  | { readonly type: "tab.title"; readonly tabId: string; readonly title: string }
  | { readonly type: "tab.mode"; readonly tabId: string; readonly permissionMode: PermissionMode }
  | { readonly type: "thread.session"; readonly tabId: string; readonly sessionId?: string; readonly agent?: AgentId }
  // What the thread's agent tells the user with `notify_user`. The core sends it for each tab that shows the thread.
  | { readonly type: "thread.notice"; readonly tabId: string; readonly message: string }
  | { readonly type: "thread.rewound"; readonly tabId: string; readonly messageId: string }
  | { readonly type: "thread.forked"; readonly tabId: string; readonly agent: AgentId; readonly threadId: string; readonly title: string; /** The folder the copy works in, if it may not be the tab's. */ readonly project?: string }
  // A request with a `reqId` ends with one answer to the client that asked: its reply, an `error`, or `done`.
  | { readonly type: "error"; readonly message: string; readonly detail?: string; readonly reqId?: string }
  | { readonly type: "done"; readonly reqId: string }
  | { readonly type: "notice"; readonly message: string }
  /** `problem` says why Comet could not list them, as when `~/.comet/plugins.json` is broken. */
  | { readonly type: "plugins"; readonly plugins: readonly PluginListing[]; readonly problem?: string }
  /** `problem` says why Comet could not list them. */
  | { readonly type: "skills"; readonly skills: readonly SkillListing[]; readonly problem?: string }
  /** `problem` says why Comet could not read `~/.comet/mcp.json`. */
  | { readonly type: "mcp.servers"; readonly servers: readonly McpServerListing[]; readonly problem?: string }
  /** `error` says why Comet did not save the server. */
  | { readonly type: "mcp.server.saved"; readonly error?: string; readonly reqId?: string }
  | { readonly type: "devices.state"; readonly state: DevicesState; readonly reqId?: string }

export { PTY_INPUT, PTY_OUTPUT, PTY_REPLAY, PTY_TAKEN, decodePtyFrame, encodePtyInput, encodePtyOutput, encodePtyReplay, encodePtyTaken, type PtyFrame } from "./pty-frame"
export { DEFLATED_JSON, decodeDeflatedFrame, encodeDeflatedFrame, type DeflatedFrame } from "./deflated-frame"
export * from "./remote"
