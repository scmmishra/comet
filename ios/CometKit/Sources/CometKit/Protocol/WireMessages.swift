import Foundation

public enum CometProtocol {
    // From version 2 the core says which subagents leave a thread's list. An older one drops none, and so still works.
    public static let version = 2
    public static let minVersion = 1
    public static let defaultPort = 7420

    public static let closeCoreStopped: UInt16 = 4002
    public static let closeRejected: UInt16 = 4003
    public static let closeAuthTimeout: UInt16 = 4004
    public static let closePairTimeout: UInt16 = 4005
    public static let closeRateLimited: UInt16 = 4008

    // A core whose welcome lists this answers `thread.load`.
    public static let threadLoad = "thread-load"
    // A core whose welcome lists this sends a thread in pages: its end first, then `session.older` on request.
    public static let threadPages = "thread-pages"
    // A core whose welcome lists this echoes a client's `clientId` on `session.send` user items, queue entries, and `session.unsent`.
    public static let sendClientId = "send-client-id"
    // A core whose welcome lists this answers `project.get` for the `models` part.
    public static let projectModels = "project-models"
    // A core whose welcome lists this names the tab of a deleted thread anew.
    public static let deleteRetitles = "delete-retitles"
    // A core whose welcome lists this changes one field of a project's settings and keeps the rest.
    public static let projectMerge = "project-merge"
    // A core whose welcome lists this answers `terminal.read`.
    public static let terminalRead = "terminal-read"
    // A core whose welcome lists this puts the request's id on its refusal of a skill or an MCP change.
    public static let settingsReplies = "settings-replies"
    // A core whose welcome lists this takes `push.register`.
    public static let push = "push"
    // Said in the hello, so the core sends a thread's history only when the phone asks for it.
    public static let historyOnRequest = "history-on-request"
    // Said in the hello, so the core sends a layout before every plugin is ready, and names what is still to come.
    public static let partialLayouts = "partial-layouts"
    // Said in the hello by an app that knows the permission mode `plan`. The core sends any other `default` in its place.
    public static let planMode = "plan-mode"
    // Said in the hello, so the core answers `done` to a request that ended with no reply of its own.
    public static let requestDone = "request-done"
    // Said in the hello, so the core deflates its large messages (`DeflatedFrame`).
    public static let deflatedFrames = "deflated-frames"
}

// MARK: - Lossless JSONValue (preserves desktop-only TabInfo fields)

public enum JSONValue: Codable, Sendable, Equatable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let b = try? container.decode(Bool.self) {
            self = .bool(b)
        } else if let n = try? container.decode(Double.self) {
            self = .number(n)
        } else if let s = try? container.decode(String.self) {
            self = .string(s)
        } else if let a = try? container.decode([JSONValue].self) {
            self = .array(a)
        } else if let o = try? container.decode([String: JSONValue].self) {
            self = .object(o)
        } else {
            self = .null
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let s): try container.encode(s)
        case .number(let n): try container.encode(n)
        case .bool(let b): try container.encode(b)
        case .object(let o): try container.encode(o)
        case .array(let a): try container.encode(a)
        case .null: try container.encodeNil()
        }
    }
}

// MARK: - Domain Types

public enum AgentId: String, Codable, Sendable, CaseIterable, Identifiable {
    case claude
    case codex
    case antigravity

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .claude: return "Claude Code"
        case .codex: return "Codex"
        case .antigravity: return "Antigravity"
        }
    }

    public var shortName: String {
        switch self {
        case .claude: return "Claude"
        case .codex: return "Codex"
        case .antigravity: return "Antigravity"
        }
    }
}

public enum PermissionMode: String, Codable, Sendable, CaseIterable, Identifiable {
    case plan
    case `default`
    case acceptEdits
    case auto
    case bypassPermissions

    public var id: String { rawValue }

    // A mode of a newer core reads as Supervised, so the message that names it still loads.
    public init(from decoder: Decoder) throws {
        self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .default
    }

    // Words as the Mac app's `models::PERMISSION` puts them.
    public var displayName: String {
        switch self {
        case .plan: "Plan"
        case .default: "Supervised"
        case .acceptEdits: "Auto-accept edits"
        case .auto: "Auto"
        case .bypassPermissions: "Full access"
        }
    }

    public var summary: String {
        switch self {
        case .plan: "Plans first, and asks before it runs commands or changes files."
        case .default: "Asks before commands and file changes."
        case .acceptEdits: "Makes edits, and asks before anything else."
        case .auto: "Approves routine actions, asks about the rest."
        case .bypassPermissions: "Edits and runs commands without asking."
        }
    }
}

public enum PermissionAnswer: String, Codable, Sendable {
    case allow
    case allowSession = "allow-session"
    case decline
    case cancel
}

public enum FollowUp: String, Codable, Sendable {
    case steer
    case queue
}

public struct TabInfo: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public var title: String
    public var project: String
    public var agent: AgentId
    public var model: String
    public var effort: String?
    public var fast: Bool?
    public var permissionMode: PermissionMode
    public var terminals: [JSONValue]
    public var files: [JSONValue]?
    public var panelActive: String?
    public var reviewScope: String?
    public var panelOpen: Bool?

    public init(
        id: String,
        title: String,
        project: String,
        agent: AgentId,
        model: String = "default",
        effort: String? = nil,
        fast: Bool? = nil,
        permissionMode: PermissionMode = .auto,
        terminals: [JSONValue] = [],
        files: [JSONValue]? = nil,
        panelActive: String? = nil,
        reviewScope: String? = nil,
        panelOpen: Bool? = nil
    ) {
        self.id = id
        self.title = title
        self.project = project
        self.agent = agent
        self.model = model
        self.effort = effort
        self.fast = fast
        self.permissionMode = permissionMode
        self.terminals = terminals
        self.files = files
        self.panelActive = panelActive
        self.reviewScope = reviewScope
        self.panelOpen = panelOpen
    }
}

public struct TextEditItem: Codable, Sendable, Equatable {
    public let before: String
    public let after: String

    public init(before: String, after: String) {
        self.before = before
        self.after = after
    }
}

public struct ToolResult: Codable, Sendable, Equatable {
    public let output: String
    public let isError: Bool
    public let stopped: Bool?

    public init(output: String, isError: Bool, stopped: Bool? = nil) {
        self.output = output
        self.isError = isError
        self.stopped = stopped
    }
}

public struct QuestionOption: Codable, Sendable, Equatable {
    public let label: String
    public let description: String?

    public init(label: String, description: String? = nil) {
        self.label = label
        self.description = description
    }
}

public struct Question: Codable, Sendable, Equatable, Identifiable {
    public let id: String?
    public let header: String
    public let question: String
    public let options: [QuestionOption]
    public let multiSelect: Bool

    public init(id: String? = nil, header: String, question: String, options: [QuestionOption], multiSelect: Bool) {
        self.id = id
        self.header = header
        self.question = question
        self.options = options
        self.multiSelect = multiSelect
    }

    // The key an answer goes under, as the Mac app's `Question::key`.
    public var key: String { id ?? question }
}

public struct ChangedFileSummary: Codable, Sendable, Equatable, Identifiable {
    public let path: String
    public let status: String
    public let additions: Int
    public let deletions: Int

    public init(path: String, status: String, additions: Int, deletions: Int) {
        self.path = path
        self.status = status
        self.additions = additions
        self.deletions = deletions
    }

    public var id: String { path }
}

public struct ImageAttachment: Codable, Sendable, Equatable {
    // `IMAGE_TYPES`, `MAX_IMAGE_BYTES` and `MAX_MESSAGE_IMAGE_BYTES` in `protocol/src/index.ts`.
    public static let types: Set<String> = ["image/png", "image/jpeg", "image/gif", "image/webp"]
    public static let maxBytes = 5 * 1024 * 1024
    public static let maxMessageBytes = 12 * 1024 * 1024

    public let mediaType: String
    public let data: String

    public init(mediaType: String, data: String) {
        self.mediaType = mediaType
        self.data = data
    }

    // The size the core checks against the limits: three bytes for every four base64 characters.
    public var measuredBytes: Int { data.utf8.count * 3 / 4 }

    public static func totalBytes(of images: some Sequence<ImageAttachment>) -> Int {
        images.reduce(0) { $0 + $1.measuredBytes }
    }

    // An image of a type the core does not send is dropped, and the message keeps the rest.
    static func decodeList<Key: CodingKey>(from c: KeyedDecodingContainer<Key>, forKey key: Key) -> [ImageAttachment] {
        ((try? c.decodeIfPresent([ImageAttachment].self, forKey: key)) ?? nil)?.filter { types.contains($0.mediaType) } ?? []
    }
}

// Why a reply was cut. `unsaid` if the core cannot say, as on a reply an older core saved.
public enum Interruption: String, Sendable, Equatable {
    case steered, stopped, failed, unsaid
}

public enum ThreadItem: Identifiable, Sendable, Equatable {
    case user(id: String, text: String, images: [ImageAttachment], at: Double?, steered: Bool?, waiting: Bool?, clientId: String? = nil)
    // The core's user item with `selfStarted`: what opened a turn the agent started itself, such as a subagent's
    // report. The user did not write it, so it is not a user message.
    case selfStarted(id: String, text: String, at: Double?)
    // The core's user item with `task`: the line that says a task of this thread ended. The user did not write it.
    case taskReport(id: String, text: String)
    case text(id: String, text: String, done: Bool, at: Double?, interrupted: Interruption?)
    case thinking(id: String, text: String?, kind: String, label: String)
    case tool(id: String, name: String, summary: String, file: String?, edits: [TextEditItem]?, result: ToolResult?, kind: String, label: String, opened: OpenTarget? = nil)
    case permission(id: String, requestId: String, tool: String, kind: String, detail: String, reason: String?, allowSession: Bool, answered: Bool?)
    case question(id: String, requestId: String, questions: [Question], answered: Bool?)
    case compaction(id: String, status: String, preTokens: Int?, postTokens: Int?, error: String?)
    case result(id: String, durationMs: Double, isError: Bool, stopped: Bool?)
    case error(id: String, message: String)
    case notice(id: String, text: String, warning: Bool, stopsTurn: Bool?)
    case changes(id: String, files: [ChangedFileSummary])
    case handoff(id: String, fromAgent: AgentId, fromModel: String?, toAgent: AgentId, toModel: String?)
    case visual(id: String, title: String?, parts: [VisualPart])
    case unknown(id: String, type: String)

    public var id: String {
        switch self {
        case .user(let id, _, _, _, _, _, _): return id
        case .selfStarted(let id, _, _): return id
        case .taskReport(let id, _): return id
        case .text(let id, _, _, _, _): return id
        case .thinking(let id, _, _, _): return id
        case .tool(let id, _, _, _, _, _, _, _, _): return id
        case .permission(let id, _, _, _, _, _, _, _): return id
        case .question(let id, _, _, _): return id
        case .compaction(let id, _, _, _, _): return id
        case .result(let id, _, _, _): return id
        case .error(let id, _): return id
        case .notice(let id, _, _, _): return id
        case .changes(let id, _): return id
        case .handoff(let id, _, _, _, _): return id
        case .visual(let id, _, _): return id
        case .unknown(let id, _): return id
        }
    }
}

// What an agent shows with Comet's `show` tool. The core draws tables, charts and diagrams as Markdown, with charts
// and diagrams in Mermaid blocks.
public enum VisualPart: Sendable, Equatable, Decodable {
    case markdown(String)
    // A press sends the option's text as the user's next message.
    case actions([String])
    case unknown

    private enum CodingKeys: String, CodingKey {
        case type, text, options
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        switch try c.decode(String.self, forKey: .type) {
        case "markdown": self = .markdown(try c.decode(String.self, forKey: .text))
        case "actions": self = .actions(try c.decode([String].self, forKey: .options))
        default: self = .unknown
        }
    }
}

extension ThreadItem: Decodable {
    private enum CodingKeys: String, CodingKey {
        case type, id, text, images, at, steered, waiting, done, interrupted, interruptedReason, clientId
        case kind, label, name, summary, file, edits, result
        case requestId, tool, detail, reason, allowSession, answered
        case questions, status, preTokens, postTokens, error
        case durationMs, isError, stopped, message, warning, stopsTurn, files
        case from, to, agent, model, selfStarted, task, title, parts, opened
    }

    private struct HandoffEnd: Decodable {
        let agent: AgentId
        let model: String?
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let type = try c.decode(String.self, forKey: .type)
        let id = try c.decode(String.self, forKey: .id)
        switch type {
        case "user" where try c.decodeIfPresent(Bool.self, forKey: .task) == true:
            self = .taskReport(id: id, text: try c.decodeIfPresent(String.self, forKey: .text) ?? "")
        case "user" where try c.decodeIfPresent(Bool.self, forKey: .selfStarted) == true:
            self = .selfStarted(id: id, text: try c.decodeIfPresent(String.self, forKey: .text) ?? "", at: try c.decodeIfPresent(Double.self, forKey: .at))
        case "user":
            self = .user(
                id: id,
                text: try c.decodeIfPresent(String.self, forKey: .text) ?? "",
                images: ImageAttachment.decodeList(from: c, forKey: .images),
                at: try c.decodeIfPresent(Double.self, forKey: .at),
                steered: try c.decodeIfPresent(Bool.self, forKey: .steered),
                waiting: try c.decodeIfPresent(Bool.self, forKey: .waiting),
                clientId: try c.decodeIfPresent(String.self, forKey: .clientId)
            )
        case "text":
            self = .text(
                id: id,
                text: try c.decodeIfPresent(String.self, forKey: .text) ?? "",
                done: try c.decodeIfPresent(Bool.self, forKey: .done) ?? false,
                at: try c.decodeIfPresent(Double.self, forKey: .at),
                interrupted: try c.decodeIfPresent(Bool.self, forKey: .interrupted) == true
                    ? (try c.decodeIfPresent(String.self, forKey: .interruptedReason)).flatMap(Interruption.init) ?? .unsaid : nil
            )
        case "thinking":
            self = .thinking(
                id: id,
                text: try c.decodeIfPresent(String.self, forKey: .text),
                kind: try c.decodeIfPresent(String.self, forKey: .kind) ?? "thought",
                label: try c.decodeIfPresent(String.self, forKey: .label) ?? "Thinking"
            )
        case "tool":
            self = .tool(
                id: id,
                name: try c.decodeIfPresent(String.self, forKey: .name) ?? "",
                summary: try c.decodeIfPresent(String.self, forKey: .summary) ?? "",
                file: try c.decodeIfPresent(String.self, forKey: .file),
                edits: try c.decodeIfPresent([TextEditItem].self, forKey: .edits),
                result: try c.decodeIfPresent(ToolResult.self, forKey: .result),
                kind: try c.decodeIfPresent(String.self, forKey: .kind) ?? "other",
                label: try c.decodeIfPresent(String.self, forKey: .label) ?? "",
                // One of a kind a newer core has leaves the step as it is.
                opened: try? c.decodeIfPresent(OpenTarget.self, forKey: .opened)
            )
        case "permission":
            self = .permission(
                id: id,
                requestId: try c.decodeIfPresent(String.self, forKey: .requestId) ?? id,
                tool: try c.decodeIfPresent(String.self, forKey: .tool) ?? "Tool",
                kind: try c.decodeIfPresent(String.self, forKey: .kind) ?? "permission",
                detail: try c.decodeIfPresent(String.self, forKey: .detail) ?? "",
                reason: try c.decodeIfPresent(String.self, forKey: .reason),
                allowSession: try c.decodeIfPresent(Bool.self, forKey: .allowSession) ?? false,
                answered: try c.decodeIfPresent(Bool.self, forKey: .answered)
            )
        case "question":
            self = .question(
                id: id,
                requestId: try c.decodeIfPresent(String.self, forKey: .requestId) ?? id,
                questions: try c.decodeIfPresent([Question].self, forKey: .questions) ?? [],
                answered: try c.decodeIfPresent(Bool.self, forKey: .answered)
            )
        case "compaction":
            self = .compaction(
                id: id,
                status: try c.decodeIfPresent(String.self, forKey: .status) ?? "done",
                preTokens: try c.decodeIfPresent(Int.self, forKey: .preTokens),
                postTokens: try c.decodeIfPresent(Int.self, forKey: .postTokens),
                error: try c.decodeIfPresent(String.self, forKey: .error)
            )
        case "result":
            self = .result(
                id: id,
                durationMs: try c.decodeIfPresent(Double.self, forKey: .durationMs) ?? 0,
                isError: try c.decodeIfPresent(Bool.self, forKey: .isError) ?? false,
                stopped: try c.decodeIfPresent(Bool.self, forKey: .stopped)
            )
        case "error":
            self = .error(id: id, message: try c.decodeIfPresent(String.self, forKey: .message) ?? "Unknown error")
        case "notice":
            self = .notice(
                id: id,
                text: try c.decodeIfPresent(String.self, forKey: .text) ?? "",
                warning: try c.decodeIfPresent(Bool.self, forKey: .warning) ?? false,
                stopsTurn: try c.decodeIfPresent(Bool.self, forKey: .stopsTurn)
            )
        case "changes":
            self = .changes(id: id, files: try c.decodeIfPresent([ChangedFileSummary].self, forKey: .files) ?? [])
        case "handoff":
            let from = try c.decode(HandoffEnd.self, forKey: .from)
            let to = try c.decode(HandoffEnd.self, forKey: .to)
            self = .handoff(id: id, fromAgent: from.agent, fromModel: from.model, toAgent: to.agent, toModel: to.model)
        case "visual":
            self = .visual(id: id, title: try c.decodeIfPresent(String.self, forKey: .title), parts: try c.decodeIfPresent([VisualPart].self, forKey: .parts) ?? [])
        default:
            self = .unknown(id: id, type: type)
        }
    }
}

public enum ThreadEvent: Sendable, Equatable, Decodable {
    case item(ThreadItem)
    case textDelta(id: String, delta: String)
    case thoughtDelta(id: String, delta: String, label: String?)
    case itemsRemove(ids: [String])
    // An older core sends no `canStop`.
    case status(busy: Bool, canStop: Bool? = nil)
    case started(model: String)
    case context(ContextReading?)
    case stopping(since: Double, unresponsive: Bool)
    case retry(attempt: Int, maxRetries: Int?, delayMs: Double, error: String)
    case subagent(Subagent)
    // Every field of a subagent but its items.
    case subagentMeta(Subagent)
    case subagentItems(id: String, items: [ThreadItem], toolUses: Int?)
    case subagentItemsRemove(id: String, ids: [String])
    case subagentsDrop(ids: [String])
    // The delegated tasks of earlier turns, whole trees at a time, with no prompt and no items. It replaces the last one.
    case subagentsEarlier([Subagent])
    case background([BackgroundCommand])
    case unknown(kind: String)

    private enum CodingKeys: String, CodingKey {
        case kind, item, id, delta, label, ids, busy, canStop, model, reading, since, unresponsive, attempt, maxRetries, delayMs, error
        case subagent, subagents, items, toolUses, tasks
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "item":
            self = .item(try c.decode(ThreadItem.self, forKey: .item))
        case "text.delta":
            self = .textDelta(id: try c.decode(String.self, forKey: .id), delta: try c.decode(String.self, forKey: .delta))
        case "thought.delta":
            self = .thoughtDelta(
                id: try c.decode(String.self, forKey: .id),
                delta: try c.decode(String.self, forKey: .delta),
                label: try c.decodeIfPresent(String.self, forKey: .label)
            )
        case "items.remove":
            self = .itemsRemove(ids: try c.decode([String].self, forKey: .ids))
        case "status":
            self = .status(busy: try c.decode(Bool.self, forKey: .busy), canStop: try c.decodeIfPresent(Bool.self, forKey: .canStop))
        case "init":
            self = .started(model: try c.decode(String.self, forKey: .model))
        case "context":
            self = .context(try c.decodeIfPresent(ContextReading.self, forKey: .reading))
        case "stopping":
            self = .stopping(since: try c.decode(Double.self, forKey: .since), unresponsive: try c.decode(Bool.self, forKey: .unresponsive))
        case "retry":
            self = .retry(
                attempt: try c.decode(Int.self, forKey: .attempt),
                maxRetries: try c.decodeIfPresent(Int.self, forKey: .maxRetries),
                delayMs: try c.decode(Double.self, forKey: .delayMs),
                error: try c.decode(String.self, forKey: .error)
            )
        case "subagent":
            self = .subagent(try c.decode(Subagent.self, forKey: .subagent))
        case "subagent.meta":
            self = .subagentMeta(try c.decode(Subagent.self, forKey: .subagent))
        case "subagent.items":
            self = .subagentItems(
                id: try c.decode(String.self, forKey: .id),
                items: try c.decode([ThreadItem].self, forKey: .items),
                toolUses: try c.decodeIfPresent(Int.self, forKey: .toolUses)
            )
        case "subagent.items.remove":
            self = .subagentItemsRemove(id: try c.decode(String.self, forKey: .id), ids: try c.decode([String].self, forKey: .ids))
        case "subagents.drop":
            self = .subagentsDrop(ids: try c.decode([String].self, forKey: .ids))
        case "subagents.earlier":
            self = .subagentsEarlier(try c.decode([Subagent].self, forKey: .subagents))
        case "background":
            self = .background(try c.decode([BackgroundCommand].self, forKey: .tasks))
        default:
            self = .unknown(kind: kind)
        }
    }
}

public struct ContextReading: Codable, Sendable, Equatable {
    public let percent: Double
    public let tokens: Int
    public let maxTokens: Int
    public let model: String?
}

public struct SpaceUpstream: Codable, Sendable, Equatable {
    public let ahead: Int
    public let behind: Int
}

public struct SpaceChanges: Codable, Sendable, Equatable {
    public let files: Int
    public let additions: Int
    public let deletions: Int
}

public struct SpaceChecks: Codable, Sendable, Equatable {
    public let passed: Int
    public let failed: Int
    public let pending: Int
}

public struct SpacePR: Codable, Sendable, Equatable {
    public let number: Int
    public let title: String
    public let url: String
    public let state: String
    public let draft: Bool
    public let checks: SpaceChecks?

    // The Mac's PR badge, except that an open PR reads Open rather than Ready.
    public var stateLabel: String {
        switch (state, draft) {
        case ("MERGED", _): "Merged"
        case ("CLOSED", _): "Closed"
        case (_, true): "Draft"
        default: "Open"
        }
    }

    // The Mac's checks badge: a failure outweighs a running check, and no checks say nothing.
    public var checksSummary: String? {
        guard let checks else { return nil }
        if checks.failed > 0 { return "\(checks.failed) \(checks.failed == 1 ? "check" : "checks") failing" }
        if checks.pending > 0 { return "\(checks.pending) \(checks.pending == 1 ? "check" : "checks") running" }
        return checks.passed > 0 ? "Checks passed" : nil
    }
}

public struct Space: Codable, Sendable, Equatable {
    public let name: String
    public let root: String
    public let branch: String
    public let upstream: SpaceUpstream?
    public let changes: SpaceChanges?
    public let pr: SpacePR?
    // Set for a folder that is a worktree of another checkout.
    public var worktree: SpaceWorktree?
}

public struct SpaceWorktree: Codable, Sendable, Equatable {
    public let main: String
}

public struct ThreadPullRequest: Decodable, Sendable, Equatable {
    public let number: Int
    public let title: String
    public let url: String
}

// The thread a fork came from. An older core leaves the agent out, and so does an agent the app does not know.
public struct ForkSource: Sendable, Equatable {
    public let id: String
    public let agent: AgentId?
}

// A saved thread of a project, as the core lists them. `updatedAt` is in milliseconds, and 0 when no agent said when.
public struct ThreadSummary: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let agent: AgentId
    public let title: String
    public let branch: String?
    public let pr: ThreadPullRequest?
    public let updatedAt: Double
    public let project: String
    public let forkedFrom: String?

    public init(id: String, agent: AgentId, title: String, branch: String? = nil, pr: ThreadPullRequest? = nil, updatedAt: Double, project: String, forkedFrom: String? = nil) {
        self.id = id
        self.agent = agent
        self.title = title
        self.branch = branch
        self.pr = pr
        self.updatedAt = updatedAt
        self.project = project
        self.forkedFrom = forkedFrom
    }

    // A thread of an agent the app does not know is dropped, and the rest of the list stays.
    static func decodeList<Key: CodingKey>(from c: KeyedDecodingContainer<Key>, forKey key: Key) throws -> [ThreadSummary] {
        try c.decode([Lossy].self, forKey: key).compactMap(\.thread)
    }

    private struct Lossy: Decodable {
        let thread: ThreadSummary?
        init(from decoder: Decoder) throws { thread = try? ThreadSummary(from: decoder) }
    }
}

public enum CommandRun: Sendable, Equatable, Decodable {
    case idle
    case running
    case exited
    case failed(code: Int)

    private enum CodingKeys: String, CodingKey {
        case state, code
    }

    // A state the app does not know reads as idle, so the row still offers Run.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        switch try c.decodeIfPresent(String.self, forKey: .state) {
        case "running": self = .running
        case "exited": self = .exited
        case "failed": self = .failed(code: (try? c.decodeIfPresent(Int.self, forKey: .code)) ?? 1)
        default: self = .idle
        }
    }
}

public struct CommandInfo: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let command: String
    public let group: String?
    public var run: CommandRun
    // The terminal that keeps its output.
    public let terminal: String?

    public init(id: String, name: String, command: String, group: String? = nil, run: CommandRun = .idle, terminal: String? = nil) {
        self.id = id
        self.name = name
        self.command = command
        self.group = group
        self.run = run
        self.terminal = terminal
    }
}

public enum ReviewScope: String, Decodable, Sendable, Equatable, Hashable, CaseIterable {
    case thread
    case git
    case branch
    case turn

    public var displayName: String {
        switch self {
        case .thread: "Thread changes"
        case .git: "Git changes"
        case .branch: "Branch changes"
        case .turn: "Last turn changes"
        }
    }
}

public struct FileChange: Decodable, Sendable, Equatable {
    public let path: String
    public let status: String
    public let additions: Int
    public let deletions: Int
    public let patch: String
}

public struct ModelOption: Codable, Sendable, Equatable, Identifiable {
    public let value: String
    public let label: String
    public let description: String
    public let runs: String?
    public let efforts: [String]
    public let defaultEffort: String?
    public let fast: Bool
    public let defaultFast: Bool?
    public let permissionModes: [PermissionMode]
    private let older: Bool?

    public init(value: String, label: String, description: String, runs: String? = nil, efforts: [String] = [], defaultEffort: String? = nil, fast: Bool = false, defaultFast: Bool? = nil, permissionModes: [PermissionMode], older: Bool = false) {
        self.value = value
        self.label = label
        self.description = description
        self.runs = runs
        self.efforts = efforts
        self.defaultEffort = defaultEffort
        self.fast = fast
        self.defaultFast = defaultFast
        self.permissionModes = permissionModes
        self.older = older ? true : nil
    }

    public var id: String { value }

    public var isOlder: Bool { older == true }

    // The chip names a model by the model it runs, as `models::option_label` does. A list row keeps `label` and puts
    // `runs` in its subtitle, as `model_picker::subtitle` does, so the default entry does not read as a duplicate.
    public var name: String { runs ?? label }

    // Claude Code's own description of its default entry already starts with the model it runs.
    public var subtitle: String {
        guard let runs, !description.hasPrefix(runs) else { return description }
        return description.isEmpty ? runs : "\(runs) · \(description)"
    }

    // `models::effort_label`: an id it does not know is capitalised.
    public static func effortLabel(_ effort: String) -> String {
        switch effort {
        case "low": "Low"
        case "medium": "Medium"
        case "high": "High"
        case "xhigh": "Extra high"
        case "max": "Max"
        case "ultra": "Ultra"
        case "minimal": "Minimal"
        case "none": "None"
        default: effort.prefix(1).uppercased() + effort.dropFirst()
        }
    }
}

public struct Skill: Codable, Sendable, Equatable {
    public let name: String
    public let description: String
    public let argumentHint: String?
    public let builtin: Bool?
    public let ownProject: Bool
    public let group: String

    public init(name: String, description: String, argumentHint: String? = nil, builtin: Bool? = nil, ownProject: Bool = false, group: String) {
        self.name = name
        self.description = description
        self.argumentHint = argumentHint
        self.builtin = builtin
        self.ownProject = ownProject
        self.group = group
    }
}

public struct UsageWindow: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let percent: Double
    public let resetsAt: String?

    public init(id: String, label: String, percent: Double, resetsAt: String? = nil) {
        self.id = id
        self.label = label
        self.percent = percent
        self.resetsAt = resetsAt
    }
}

public struct PlanUsage: Codable, Sendable, Equatable {
    public let windows: [UsageWindow]

    public init(windows: [UsageWindow]) {
        self.windows = windows
    }
}

public struct AgentAccount: Codable, Sendable, Equatable {
    public let plan: String?

    public init(plan: String? = nil) {
        self.plan = plan
    }
}

public struct AgentInfo: Codable, Sendable, Equatable, Identifiable {
    public let id: AgentId
    public var name: String
    public var state: String
    public var problem: String?
    public var version: AgentVersion?
    public var models: [ModelOption]
    public var features: [String]
    public var account: AgentAccount?
    public var usage: PlanUsage?
    public var usageProblem: String?

    public init(
        id: AgentId, name: String, state: String, problem: String? = nil, version: AgentVersion? = nil, models: [ModelOption], features: [String],
        account: AgentAccount? = nil, usage: PlanUsage? = nil, usageProblem: String? = nil
    ) {
        self.id = id
        self.name = name
        self.state = state
        self.problem = problem
        self.version = version
        self.models = models
        self.features = features
        self.account = account
        self.usage = usage
        self.usageProblem = usageProblem
    }

    public var isReady: Bool { state == "ready" }

    public func model(_ value: String) -> ModelOption? {
        models.first { $0.value == value }
    }

    // The picker lists the current models, and the older ones only once asked, as `model_picker::model_list` does.
    public func models(showingOlder: Bool) -> [ModelOption] {
        showingOlder ? models : models.filter { !$0.isOlder }
    }

    public var hasOlderModels: Bool { models.contains(where: \.isOlder) }

    // Words as the Mac app's `agents::state_sentence` puts them.
    public var stateSentence: String {
        switch state {
        case "checking": "Checking \(name)…"
        case "ready": "\(name) is ready"
        case "missing": "\(name) is not installed"
        case "signed-out": "\(name) is not signed in"
        case "installing": "Installing \(name)…"
        case "signing-in": "Signing in to \(name)…"
        case "updating": "Updating \(name)…"
        default: name
        }
    }
}

// The fields of an agent that changed. A field the core leaves out stays as it was, and a null clears it.
public struct AgentPatch: Decodable, Sendable, Equatable {
    public let id: AgentId
    public var state: String?
    public var name: String?
    public var problem: String??
    public var version: AgentVersion??
    public var models: [ModelOption]?
    public var features: [String]?
    public var account: AgentAccount??
    public var usage: PlanUsage??
    public var usageProblem: String??

    public init(id: AgentId, state: String? = nil, name: String? = nil, problem: String?? = nil, version: AgentVersion?? = nil, models: [ModelOption]? = nil, features: [String]? = nil, account: AgentAccount?? = nil, usage: PlanUsage?? = nil, usageProblem: String?? = nil) {
        self.id = id
        self.state = state
        self.name = name
        self.problem = problem
        self.version = version
        self.models = models
        self.features = features
        self.account = account
        self.usage = usage
        self.usageProblem = usageProblem
    }

    private enum CodingKeys: String, CodingKey {
        case id, state, name, problem, version, models, features, account, usage, usageProblem
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func clearable<T: Decodable>(_ key: CodingKeys) throws -> T?? {
            guard c.contains(key) else { return nil }
            return .some(try c.decodeIfPresent(T.self, forKey: key))
        }
        id = try c.decode(AgentId.self, forKey: .id)
        state = try c.decodeIfPresent(String.self, forKey: .state)
        name = try c.decodeIfPresent(String.self, forKey: .name)
        problem = try clearable(.problem)
        version = try clearable(.version)
        models = try c.decodeIfPresent([ModelOption].self, forKey: .models)
        features = try c.decodeIfPresent([String].self, forKey: .features)
        account = try clearable(.account)
        usage = try clearable(.usage)
        usageProblem = try clearable(.usageProblem)
    }

    public func apply(to agent: inout AgentInfo) {
        if let state { agent.state = state }
        if let name { agent.name = name }
        if let problem { agent.problem = problem }
        if let version { agent.version = version }
        if let models { agent.models = models }
        if let features { agent.features = features }
        if let account { agent.account = account }
        if let usage { agent.usage = usage }
        if let usageProblem { agent.usageProblem = usageProblem }
    }
}

public struct QueuedMessage: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let text: String
    public let images: [ImageAttachment]
    public let task: Bool
    public let clientId: String?

    public init(id: String, text: String, images: [ImageAttachment] = [], task: Bool = false, clientId: String? = nil) {
        self.id = id
        self.text = text
        self.images = images
        self.task = task
        self.clientId = clientId
    }

    private enum CodingKeys: String, CodingKey {
        case id, text, images, task, clientId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        text = try c.decode(String.self, forKey: .text)
        images = ImageAttachment.decodeList(from: c, forKey: .images)
        task = try c.decodeIfPresent(Bool.self, forKey: .task) ?? false
        clientId = try c.decodeIfPresent(String.self, forKey: .clientId)
    }
}

public struct FsEntry: Codable, Sendable, Equatable, Identifiable {
    public let name: String
    public let path: String
    public let git: Bool?
    public let hidden: Bool?

    public var id: String { path }
}

public struct AgentDefaults: Codable, Sendable, Equatable {
    public var model: String
    public var effort: String?
    public var permissionMode: PermissionMode
}

public struct ThreadDefaults: Codable, Sendable, Equatable {
    public var agent: AgentId
    public var followUp: FollowUp
}

public struct CometSettings: Decodable, Sendable, Equatable {
    public var threads: ThreadDefaults
    public var agents: [String: AgentDefaults]
    // By the project's folder.
    public var projects: [String: ProjectSettings]
    public var colorTheme: ColorTheme

    private enum CodingKeys: String, CodingKey {
        case threads, agents, projects, appearance
    }

    private struct Appearance: Decodable {
        let colorTheme: String?
    }

    public init(threads: ThreadDefaults, agents: [String: AgentDefaults], projects: [String: ProjectSettings] = [:], colorTheme: ColorTheme = .comet) {
        self.threads = threads
        self.agents = agents
        self.projects = projects
        self.colorTheme = colorTheme
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        threads = try c.decode(ThreadDefaults.self, forKey: .threads)
        agents = try c.decode([String: AgentDefaults].self, forKey: .agents)
        projects = try c.decodeIfPresent([String: ProjectSettings].self, forKey: .projects) ?? [:]
        // A theme of a newer core shows as Comet's own.
        colorTheme = try c.decodeIfPresent(Appearance.self, forKey: .appearance)?.colorTheme.flatMap(ColorTheme.init) ?? .comet
    }
}

// MARK: - Incoming Server Messages

private extension KeyedDecodingContainer {
    // An agent whose list could not be read is null, and one this app does not know is dropped.
    func decodeByAgent<T: Decodable>(forKey key: Key) throws -> [AgentId: [T]] {
        try decode([String: [T]?].self, forKey: key).reduce(into: [:]) { result, entry in
            if let agent = AgentId(rawValue: entry.key), let list = entry.value { result[agent] = list }
        }
    }
}

public enum IncomingMessage: Sendable, Decodable {
    // Pre-auth remote bridge messages
    case remoteChallenge(nonce: String, serverId: String, hostname: String)
    case remotePairPending(confirmCode: String, expiresAt: Double)
    case remoteReady(deviceId: String, deviceName: String)
    case remoteRejected(reason: String)

    // Core Wire Protocol v1 messages
    case welcome(ok: Bool, protocolVersion: Int, coreVersion: String, hostname: String?, home: String?, features: [String], reason: String?)
    case settings(CometSettings)
    case tabs(tabs: [TabInfo], active: String?)
    case recent(projects: [String])
    case agents([AgentInfo])
    case agentPatch(AgentPatch)
    case projectSpace(project: String, space: Space?)
    case projectSkills(project: String, skills: [AgentId: [Skill]])
    case projectModels(project: String, models: [AgentId: [ModelOption]])
    case projectCommands(project: String, commands: [CommandInfo])
    case projectIcons(project: String, icons: [String])
    case projectThreads(project: String, threads: [ThreadSummary])
    case projectPlugins(project: String, plugins: PluginContributions)
    case setups([ProjectSetup])
    case layout(tabId: String, layout: TabLayout)
    case pluginOps(plugin: String, ops: [UiOp], reset: Bool)
    case panelShow(tabId: String, id: String)
    case review(tabId: String, scope: String, dir: String, files: [ReviewFile], rev: String?, unchanged: Bool, reqId: String?)
    case filesFound(project: String, query: String, paths: [String], reqId: String?)
    // `older` is set when the core holds items above these, and is what the phone sends back for them.
    case sessionHistory(tabId: String, items: [ThreadItem], context: ContextReading?, rows: [ThreadRow]?, older: String? = nil, forkedFrom: ForkSource? = nil)
    case sessionOlder(tabId: String, before: String, older: String?, items: [ThreadItem])
    case sessionRows(tabId: String, rows: [ThreadRow])
    case sessionRowsPatch(tabId: String, from: Int, rows: [ThreadRow])
    case sessionEvent(tabId: String, event: ThreadEvent)
    case subagentLoaded(tabId: String, subagent: Subagent, reqId: String?)
    case sessionUnsent(tabId: String, text: String, images: [ImageAttachment], newWorktree: Bool, clientId: String? = nil)
    // No worktree comes for the tab's message. `again` says that the next message asks for one again.
    case worktreeWaitEnded(tabId: String, again: Bool)
    case worktreeLosses(tabId: String, WorktreeLosses, reqId: String?)
    case worktreeRemoved(tabId: String)
    case terminalScreen(TerminalAnswer)
    case queue(tabId: String, messages: [QueuedMessage], held: Bool)
    case tabTitle(tabId: String, title: String)
    case tabMoved(tabId: String, project: String)
    case tabReopened(tab: TabInfo, index: Int)
    case tabMode(tabId: String, permissionMode: PermissionMode)
    case threadBranch(tabId: String, branch: String?)
    // The saved thread a tab runs. Nil while the tab has none.
    case threadSession(tabId: String, sessionId: String?, agent: AgentId?)
    // A core that forks into another folder than the source's names it.
    case threadForked(tabId: String, agent: AgentId, threadId: String, title: String, project: String?)
    case threadRewound(tabId: String, messageId: String)
    case fsEntries(path: String, parent: String?, home: String, entries: [FsEntry], error: String?, reqId: String?)
    case asset(key: String, mediaType: String?, data: String?, missing: Bool, reqId: String?)
    case fileFound(file: String, reqId: String?)
    case file(FileView, reqId: String?)
    case error(message: String, detail: String?, reqId: String?)
    case done(reqId: String)
    case mcpServers([McpServerListing], problem: String?)
    // `error` says why the core did not save the server.
    case mcpServerSaved(error: String?, reqId: String?)
    case skills([SkillListing], problem: String?)
    case plugins([PluginListing], problem: String?)
    case notice(message: String)
    case unknown(type: String)

    private enum CodingKeys: String, CodingKey {
        case type, nonce, serverId, hostname, confirmCode, expiresAt, deviceId, deviceName, reason
        case ok, `protocol`, coreVersion, home, features
        case settings, tabs, active, projects, agents
        case id, state
        case project, part, value
        case tabId, items, context, event, messages, held, title, permissionMode, branch
        case text, images, newWorktree, clientId
        case path, parent, entries, error, reqId, message, detail, query, paths, sessionId, agent
        case scope, dir, files, rev, unchanged, rows, from, older, before, subagent
        case setups, layout, plugin, ops, reset
        case key, mediaType, data, missing
        case tab, index
        case threadId, messageId, forkedFrom, forkedFromAgent, file
        case servers, problem, skills, plugins, again
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let type = try c.decode(String.self, forKey: .type)
        switch type {
        case "remote.challenge":
            self = .remoteChallenge(
                nonce: try c.decode(String.self, forKey: .nonce),
                serverId: try c.decode(String.self, forKey: .serverId),
                hostname: try c.decode(String.self, forKey: .hostname)
            )
        case "remote.pair.pending":
            self = .remotePairPending(
                confirmCode: try c.decode(String.self, forKey: .confirmCode),
                expiresAt: try c.decode(Double.self, forKey: .expiresAt)
            )
        case "remote.ready":
            self = .remoteReady(
                deviceId: try c.decode(String.self, forKey: .deviceId),
                deviceName: try c.decode(String.self, forKey: .deviceName)
            )
        case "remote.rejected":
            self = .remoteRejected(reason: try c.decode(String.self, forKey: .reason))
        case "welcome":
            self = .welcome(
                ok: try c.decode(Bool.self, forKey: .ok),
                protocolVersion: try c.decode(Int.self, forKey: .`protocol`),
                coreVersion: try c.decode(String.self, forKey: .coreVersion),
                hostname: try c.decodeIfPresent(String.self, forKey: .hostname),
                home: try c.decodeIfPresent(String.self, forKey: .home),
                features: try c.decodeIfPresent([String].self, forKey: .features) ?? [],
                reason: try c.decodeIfPresent(String.self, forKey: .reason)
            )
        case "settings":
            self = .settings(try c.decode(CometSettings.self, forKey: .settings))
        case "tabs":
            self = .tabs(
                tabs: try c.decode([TabInfo].self, forKey: .tabs),
                active: try c.decodeIfPresent(String.self, forKey: .active)
            )
        case "recent":
            self = .recent(projects: try c.decode([String].self, forKey: .projects))
        case "agents":
            self = .agents(try c.decode([AgentInfo].self, forKey: .agents))
        case "agent.patch":
            self = .agentPatch(try AgentPatch(from: decoder))
        case "project":
            let part = try c.decode(String.self, forKey: .part)
            let proj = try c.decode(String.self, forKey: .project)
            if part == "space" {
                self = .projectSpace(project: proj, space: try c.decodeIfPresent(Space.self, forKey: .value))
            } else if part == "skills" {
                self = .projectSkills(project: proj, skills: try c.decodeByAgent(forKey: .value))
            } else if part == "models" {
                self = .projectModels(project: proj, models: try c.decodeByAgent(forKey: .value))
            } else if part == "commands" {
                self = .projectCommands(project: proj, commands: try c.decode([CommandInfo].self, forKey: .value))
            } else if part == "icons" {
                self = .projectIcons(project: proj, icons: try c.decode([String].self, forKey: .value))
            } else if part == "threads" {
                self = .projectThreads(project: proj, threads: try ThreadSummary.decodeList(from: c, forKey: .value))
            } else if part == "plugins" {
                self = .projectPlugins(project: proj, plugins: try c.decode(PluginContributions.self, forKey: .value))
            } else {
                self = .unknown(type: "project.\(part)")
            }
        case "setups":
            self = .setups(try c.decode([ProjectSetup].self, forKey: .setups))
        case "layout":
            self = .layout(
                tabId: try c.decode(String.self, forKey: .tabId),
                layout: try c.decode(TabLayout.self, forKey: .layout)
            )
        case "plugin.ops":
            self = .pluginOps(
                plugin: try c.decode(String.self, forKey: .plugin),
                ops: try c.decode([UiOp].self, forKey: .ops),
                reset: try c.decodeIfPresent(Bool.self, forKey: .reset) ?? false
            )
        case "panel.show":
            self = .panelShow(
                tabId: try c.decode(String.self, forKey: .tabId),
                id: try c.decode(String.self, forKey: .id)
            )
        case "review":
            // The patches are parsed here, off the main actor, since a review can hold thousands of lines.
            self = .review(
                tabId: try c.decode(String.self, forKey: .tabId),
                scope: try c.decode(String.self, forKey: .scope),
                dir: try c.decode(String.self, forKey: .dir),
                files: try c.decode([FileChange].self, forKey: .files).map(ReviewFile.init),
                rev: try c.decodeIfPresent(String.self, forKey: .rev),
                unchanged: try c.decodeIfPresent(Bool.self, forKey: .unchanged) ?? false,
                reqId: try c.decodeIfPresent(String.self, forKey: .reqId)
            )
        case "session.history":
            self = .sessionHistory(
                tabId: try c.decode(String.self, forKey: .tabId),
                items: try c.decode([ThreadItem].self, forKey: .items),
                context: try c.decodeIfPresent(ContextReading.self, forKey: .context),
                rows: try c.decodeIfPresent([ThreadRow].self, forKey: .rows),
                older: try c.decodeIfPresent(String.self, forKey: .older),
                forkedFrom: try c.decodeIfPresent(String.self, forKey: .forkedFrom).map { ForkSource(id: $0, agent: try? c.decode(AgentId.self, forKey: .forkedFromAgent)) }
            )
        case "session.older":
            self = .sessionOlder(
                tabId: try c.decode(String.self, forKey: .tabId),
                before: try c.decode(String.self, forKey: .before),
                older: try c.decodeIfPresent(String.self, forKey: .older),
                items: try c.decode([ThreadItem].self, forKey: .items)
            )
        case "session.rows":
            self = .sessionRows(tabId: try c.decode(String.self, forKey: .tabId), rows: try c.decode([ThreadRow].self, forKey: .rows))
        case "session.rows.patch":
            self = .sessionRowsPatch(
                tabId: try c.decode(String.self, forKey: .tabId),
                from: try c.decode(Int.self, forKey: .from),
                rows: try c.decode([ThreadRow].self, forKey: .rows)
            )
        case "session.event":
            self = .sessionEvent(
                tabId: try c.decode(String.self, forKey: .tabId),
                event: try c.decode(ThreadEvent.self, forKey: .event)
            )
        case "session.unsent":
            self = .sessionUnsent(
                tabId: try c.decode(String.self, forKey: .tabId),
                text: try c.decodeIfPresent(String.self, forKey: .text) ?? "",
                images: ImageAttachment.decodeList(from: c, forKey: .images),
                newWorktree: try c.decodeIfPresent(Bool.self, forKey: .newWorktree) ?? false,
                clientId: try c.decodeIfPresent(String.self, forKey: .clientId)
            )
        case "worktree.waitEnded":
            self = .worktreeWaitEnded(tabId: try c.decode(String.self, forKey: .tabId), again: try c.decode(Bool.self, forKey: .again))
        case "worktree.losses":
            self = .worktreeLosses(tabId: try c.decode(String.self, forKey: .tabId), try WorktreeLosses(from: decoder), reqId: try c.decodeIfPresent(String.self, forKey: .reqId))
        case "worktree.removed":
            self = .worktreeRemoved(tabId: try c.decode(String.self, forKey: .tabId))
        case "terminal.screen":
            self = .terminalScreen(try TerminalAnswer(from: decoder))
        case "queue":
            self = .queue(
                tabId: try c.decode(String.self, forKey: .tabId),
                messages: try c.decode([QueuedMessage].self, forKey: .messages),
                held: try c.decode(Bool.self, forKey: .held)
            )
        case "tab.title":
            self = .tabTitle(
                tabId: try c.decode(String.self, forKey: .tabId),
                title: try c.decode(String.self, forKey: .title)
            )
        case "tab.moved":
            self = .tabMoved(
                tabId: try c.decode(String.self, forKey: .tabId),
                project: try c.decode(String.self, forKey: .project)
            )
        case "tab.reopened":
            self = .tabReopened(
                tab: try c.decode(TabInfo.self, forKey: .tab),
                index: try c.decode(Int.self, forKey: .index)
            )
        case "tab.mode":
            self = .tabMode(
                tabId: try c.decode(String.self, forKey: .tabId),
                permissionMode: try c.decode(PermissionMode.self, forKey: .permissionMode)
            )
        case "thread.branch":
            self = .threadBranch(
                tabId: try c.decode(String.self, forKey: .tabId),
                branch: try c.decodeIfPresent(String.self, forKey: .branch)
            )
        case "thread.session":
            self = .threadSession(
                tabId: try c.decode(String.self, forKey: .tabId),
                sessionId: try c.decodeIfPresent(String.self, forKey: .sessionId),
                agent: try? c.decodeIfPresent(AgentId.self, forKey: .agent)
            )
        case "thread.forked":
            self = .threadForked(
                tabId: try c.decode(String.self, forKey: .tabId),
                agent: try c.decode(AgentId.self, forKey: .agent),
                threadId: try c.decode(String.self, forKey: .threadId),
                title: try c.decode(String.self, forKey: .title),
                project: try c.decodeIfPresent(String.self, forKey: .project)
            )
        case "thread.rewound":
            self = .threadRewound(
                tabId: try c.decode(String.self, forKey: .tabId),
                messageId: try c.decode(String.self, forKey: .messageId)
            )
        case "fs.entries":
            self = .fsEntries(
                path: try c.decode(String.self, forKey: .path),
                parent: try c.decodeIfPresent(String.self, forKey: .parent),
                home: try c.decode(String.self, forKey: .home),
                entries: try c.decode([FsEntry].self, forKey: .entries),
                error: try c.decodeIfPresent(String.self, forKey: .error),
                reqId: try c.decodeIfPresent(String.self, forKey: .reqId)
            )
        case "asset":
            self = .asset(
                key: try c.decode(String.self, forKey: .key),
                mediaType: try c.decodeIfPresent(String.self, forKey: .mediaType),
                data: try c.decodeIfPresent(String.self, forKey: .data),
                missing: try c.decodeIfPresent(Bool.self, forKey: .missing) ?? false,
                reqId: try c.decodeIfPresent(String.self, forKey: .reqId)
            )
        case "subagent.loaded":
            self = .subagentLoaded(
                tabId: try c.decode(String.self, forKey: .tabId),
                subagent: try c.decode(Subagent.self, forKey: .subagent),
                reqId: try c.decodeIfPresent(String.self, forKey: .reqId)
            )
        case "files.found":
            self = .filesFound(
                project: try c.decode(String.self, forKey: .project),
                query: try c.decode(String.self, forKey: .query),
                paths: try c.decode([String].self, forKey: .paths),
                reqId: try c.decodeIfPresent(String.self, forKey: .reqId)
            )
        case "file.found":
            self = .fileFound(file: try c.decode(String.self, forKey: .file), reqId: try c.decodeIfPresent(String.self, forKey: .reqId))
        case "file":
            self = .file(try c.decode(FileView.self, forKey: .file), reqId: try c.decodeIfPresent(String.self, forKey: .reqId))
        case "error":
            self = .error(
                message: try c.decode(String.self, forKey: .message),
                detail: try c.decodeIfPresent(String.self, forKey: .detail),
                reqId: try c.decodeIfPresent(String.self, forKey: .reqId)
            )
        case "done":
            self = .done(reqId: try c.decode(String.self, forKey: .reqId))
        case "mcp.servers":
            self = .mcpServers(try c.decode([McpServerListing].self, forKey: .servers), problem: try c.decodeIfPresent(String.self, forKey: .problem))
        case "skills":
            self = .skills(try c.decode([SkillListing].self, forKey: .skills), problem: try c.decodeIfPresent(String.self, forKey: .problem))
        case "plugins":
            self = .plugins(try c.decode([PluginListing].self, forKey: .plugins), problem: try c.decodeIfPresent(String.self, forKey: .problem))
        case "mcp.server.saved":
            self = .mcpServerSaved(error: try c.decodeIfPresent(String.self, forKey: .error), reqId: try c.decodeIfPresent(String.self, forKey: .reqId))
        case "notice":
            self = .notice(message: try c.decode(String.self, forKey: .message))
        default:
            self = .unknown(type: type)
        }
    }
}

// MARK: - Outbound Encoders

public enum OutboundMessage {
    public static func remoteAuth(deviceId: String, publicKey: String, signature: String) throws -> String {
        try encodeJSON([
            "type": "remote.auth",
            "deviceId": deviceId,
            "publicKey": publicKey,
            "signature": signature,
        ])
    }

    public static func remotePair(pairingCode: String, name: String, publicKey: String, signature: String) throws -> String {
        try encodeJSON([
            "type": "remote.pair",
            "pairingCode": pairingCode,
            "name": name,
            "publicKey": publicKey,
            "signature": signature,
        ])
    }

    public static func hello(appVersion: String = "0.1.0-beta", deflated: Bool = true) throws -> String {
        struct Payload: Encodable {
            let type = "hello"
            let `protocol` = CometProtocol.version
            let minProtocol = CometProtocol.minVersion
            let appVersion: String
            let features: [String]
        }
        let features = [CometProtocol.historyOnRequest, CometProtocol.partialLayouts, CometProtocol.planMode, CometProtocol.requestDone]
        return try encodeEncodable(Payload(appVersion: appVersion, features: features + (deflated ? [CometProtocol.deflatedFrames] : [])))
    }

    public static func usageGet() throws -> String {
        try encodeJSON(["type": "usage.get"])
    }

    public static func tabsSave(tabs: [TabInfo], active: String?) throws -> String {
        struct Payload: Encodable {
            let type = "tabs.save"
            let tabs: [TabInfo]
            let active: String?
        }
        return try encodeEncodable(Payload(tabs: tabs, active: active))
    }

    public static func tabReopen() throws -> String {
        try encodeJSON(["type": "tab.reopen"])
    }

    public static func sessionSend(tabId: String, text: String, images: [ImageAttachment] = [], followUp: FollowUp? = nil, newWorktree: Bool = false, clientId: String? = nil) throws -> String {
        struct Payload: Encodable {
            let type = "session.send"
            let tabId: String
            let text: String
            let images: [ImageAttachment]?
            let followUp: FollowUp?
            let newWorktree: Bool?
            let clientId: String?
        }
        return try encodeEncodable(Payload(tabId: tabId, text: text, images: images.isEmpty ? nil : images, followUp: followUp, newWorktree: newWorktree ? true : nil, clientId: clientId))
    }

    public static func commandsRun(project: String, ids: [String]) throws -> String {
        try commands("commands.run", project: project, ids: ids)
    }

    public static func commandsStop(project: String, ids: [String]) throws -> String {
        try commands("commands.stop", project: project, ids: ids)
    }

    static func commandsRemove(project: String, ids: [String], reqId: String) throws -> String {
        try commands("commands.remove", project: project, ids: ids, reqId: reqId)
    }

    private static func commands(_ type: String, project: String, ids: [String], reqId: String? = nil) throws -> String {
        struct Payload: Encodable {
            let type: String
            let project: String
            let ids: [String]
            let reqId: String?
        }
        return try encodeEncodable(Payload(type: type, project: project, ids: ids, reqId: reqId))
    }

    public static func reviewGet(tabId: String, scope: ReviewScope, rev: String?, reqId: String) throws -> String {
        struct Payload: Encodable {
            let type = "review.get"
            let tabId: String
            let scope: String
            let rev: String?
            let reqId: String
        }
        return try encodeEncodable(Payload(tabId: tabId, scope: scope.rawValue, rev: rev, reqId: reqId))
    }

    public static func tasksStop(tabId: String, ids: [String]) throws -> String {
        struct Payload: Encodable {
            let type = "tasks.stop"
            let tabId: String
            let ids: [String]
        }
        return try encodeEncodable(Payload(tabId: tabId, ids: ids))
    }

    public static func sessionInterrupt(tabId: String) throws -> String {
        try encodeJSON(["type": "session.interrupt", "tabId": tabId])
    }

    public static func sessionForceStop(tabId: String) throws -> String {
        try encodeJSON(["type": "session.forceStop", "tabId": tabId])
    }

    public static func permissionAnswer(tabId: String, requestId: String, answer: PermissionAnswer) throws -> String {
        try encodeJSON([
            "type": "permission.answer",
            "tabId": tabId,
            "requestId": requestId,
            "answer": answer.rawValue,
        ])
    }

    public static func questionAnswer(tabId: String, requestId: String, answers: [String: String]?) throws -> String {
        struct Payload: Encodable {
            let type = "question.answer"
            let tabId: String
            let requestId: String
            let answers: [String: String]?
        }
        return try encodeEncodable(Payload(tabId: tabId, requestId: requestId, answers: answers))
    }

    public static func projectGet(project: String, part: String = "space", reqId: String? = nil) throws -> String {
        struct Payload: Encodable {
            let type = "project.get"
            let project: String
            let part: String
            let reqId: String?
        }
        return try encodeEncodable(Payload(project: project, part: part, reqId: reqId))
    }

    public static func fsList(path: String? = nil, reqId: String? = nil) throws -> String {
        struct Payload: Encodable {
            let type = "fs.list"
            let path: String?
            let reqId: String?
        }
        return try encodeEncodable(Payload(path: path, reqId: reqId))
    }

    public static func filesSearch(project: String, query: String, reqId: String) throws -> String {
        try encodeJSON(["type": "files.search", "project": project, "query": query, "reqId": reqId])
    }

    public static func fileFind(project: String, path: String, reqId: String) throws -> String {
        try encodeJSON(["type": "file.find", "project": project, "path": path, "reqId": reqId])
    }

    public static func fileRead(project: String, path: String, stamp: String?, reqId: String) throws -> String {
        struct Payload: Encodable {
            let type = "file.read"
            let project: String
            let path: String
            let stamp: String?
            let reqId: String
        }
        return try encodeEncodable(Payload(project: project, path: path, stamp: stamp, reqId: reqId))
    }

    public static func threadClear(tabId: String) throws -> String {
        try encodeJSON(["type": "thread.clear", "tabId": tabId])
    }

    public static func branchRestore(tabId: String) throws -> String {
        try encodeJSON(["type": "branch.restore", "tabId": tabId])
    }

    public static func threadRename(tabId: String, title: String) throws -> String {
        try encodeJSON(["type": "thread.rename", "tabId": tabId, "title": title])
    }

    public static func threadFork(tabId: String, messageId: String?) throws -> String {
        struct Payload: Encodable {
            let type = "thread.fork"
            let tabId: String
            let messageId: String?
        }
        return try encodeEncodable(Payload(tabId: tabId, messageId: messageId))
    }

    public static func threadRewind(tabId: String, messageId: String, restoreFiles: Bool) throws -> String {
        struct Payload: Encodable {
            let type = "thread.rewind"
            let tabId: String
            let messageId: String
            let restoreFiles: Bool
        }
        return try encodeEncodable(Payload(tabId: tabId, messageId: messageId, restoreFiles: restoreFiles))
    }

    public static func threadDelete(tabId: String, sessionId: String) throws -> String {
        try encodeJSON(["type": "thread.delete", "tabId": tabId, "sessionId": sessionId])
    }

    public static func threadResume(tabId: String, agent: AgentId, threadId: String, reqId: String) throws -> String {
        try encodeJSON(["type": "thread.resume", "tabId": tabId, "agent": agent.rawValue, "threadId": threadId, "reqId": reqId])
    }

    public static func threadLoad(tabId: String) throws -> String {
        try encodeJSON(["type": "thread.load", "tabId": tabId])
    }

    // The core answers with the items of the last `turns` turns and every row.
    public static func threadLoad(tabId: String, turns: Int) throws -> String {
        struct Payload: Encodable {
            let type = "thread.load"
            let tabId: String
            let turns: Int
        }
        return try encodeEncodable(Payload(tabId: tabId, turns: turns))
    }

    public static func threadOlder(tabId: String, before: String, reqId: String) throws -> String {
        try encodeJSON(["type": "thread.older", "tabId": tabId, "before": before, "reqId": reqId])
    }

    public static func subagentLoad(tabId: String, id: String, reqId: String) throws -> String {
        try encodeJSON(["type": "subagent.load", "tabId": tabId, "id": id, "reqId": reqId])
    }

    public static func queueSend(tabId: String, id: String) throws -> String {
        try encodeJSON(["type": "queue.send", "tabId": tabId, "id": id])
    }

    public static func queueRemove(tabId: String, id: String) throws -> String {
        try encodeJSON(["type": "queue.remove", "tabId": tabId, "id": id])
    }

    public static func queueResume(tabId: String) throws -> String {
        try encodeJSON(["type": "queue.resume", "tabId": tabId])
    }

    public static func layoutGet(tabId: String) throws -> String {
        try encodeJSON(["type": "layout.get", "tabId": tabId])
    }

    public static func layoutVisible(tabId: String?, views: [String]) throws -> String {
        struct Payload: Encodable {
            let type = "layout.visible"
            let tabId: String?
            let views: [String]
        }
        return try encodeEncodable(Payload(tabId: tabId, views: views))
    }

    public static func panelOpen(tabId: String, panel: String, params: [String: JSONValue] = [:]) throws -> String {
        struct Payload: Encodable {
            let type = "panel.open"
            let tabId: String
            let panel: String
            let params: [String: JSONValue]
        }
        return try encodeEncodable(Payload(tabId: tabId, panel: panel, params: params))
    }

    public static func panelClose(tabId: String, id: String) throws -> String {
        try encodeJSON(["type": "panel.close", "tabId": tabId, "id": id])
    }

    public static func setupOpen(tabId: String, setup: String) throws -> String {
        try encodeJSON(["type": "setup.open", "tabId": tabId, "setup": setup])
    }

    public static func pluginCommand(tabId: String, command: String, input: String? = nil) throws -> String {
        struct Payload: Encodable {
            let type = "plugin.command"
            let tabId: String
            let command: String
            let input: String?
        }
        return try encodeEncodable(Payload(tabId: tabId, command: command, input: input))
    }

    public static func pluginEvent(plugin: String, handler: Int, args: [JSONValue] = []) throws -> String {
        struct Payload: Encodable {
            let type = "plugin.event"
            let plugin: String
            let handler: Int
            let args: [JSONValue]
        }
        return try encodeEncodable(Payload(plugin: plugin, handler: handler, args: args))
    }

    public static func pluginsReload() throws -> String {
        try encodeJSON(["type": "plugins.reload"])
    }

    public static func setupsGet(project: String) throws -> String {
        try encodeJSON(["type": "setups.get", "project": project])
    }

    public static func assetGet(key: String, kind: String, project: String?, path: String, reqId: String? = nil) throws -> String {
        struct Payload: Encodable {
            let type = "asset.get"
            let key: String
            let kind: String
            let project: String?
            let path: String
            // The phone cannot draw an SVG, so the core sends one as a PNG.
            let raster = true
            let reqId: String?
        }
        return try encodeEncodable(Payload(key: key, kind: kind, project: project, path: path, reqId: reqId))
    }

    static func encodeJSON(_ dict: [String: String]) throws -> String {
        try encodeEncodable(dict)
    }

    static func encodeEncodable<T: Encodable>(_ value: T) throws -> String {
        let data = try JSONEncoder().encode(value)
        return String(decoding: data, as: UTF8.self)
    }
}
