import Foundation

public enum CometProtocol {
    public static let version = 1
    public static let minVersion = 1
    public static let defaultPort = 7420

    public static let closeCoreStopped: UInt16 = 4002
    public static let closeRejected: UInt16 = 4003
    public static let closeAuthTimeout: UInt16 = 4004
    public static let closePairTimeout: UInt16 = 4005
    public static let closeRateLimited: UInt16 = 4008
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
    case `default`
    case acceptEdits
    case auto
    case bypassPermissions

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .default: return "Supervised"
        case .acceptEdits: return "Accept Edits"
        case .auto: return "Auto"
        case .bypassPermissions: return "Bypass"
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

    public var projectName: String {
        let trimmed = project.hasSuffix("/") && project.count > 1 ? String(project.dropLast()) : project
        return URL(fileURLWithPath: trimmed).lastPathComponent
    }
}

public struct TextEditItem: Codable, Sendable, Equatable {
    public let before: String
    public let after: String
}

public struct ToolResult: Codable, Sendable, Equatable {
    public let output: String
    public let isError: Bool
    public let stopped: Bool?
}

public struct QuestionOption: Codable, Sendable, Equatable {
    public let label: String
    public let description: String?
}

public struct Question: Codable, Sendable, Equatable, Identifiable {
    public let id: String?
    public let header: String
    public let question: String
    public let options: [QuestionOption]
    public let multiSelect: Bool

    public var stableId: String { id ?? "\(header):\(question)" }
}

public struct ChangedFileSummary: Codable, Sendable, Equatable, Identifiable {
    public let path: String
    public let status: String
    public let additions: Int
    public let deletions: Int

    public var id: String { path }
}

public enum ThreadItem: Identifiable, Sendable, Equatable {
    case user(id: String, text: String, at: Double?, steered: Bool?, waiting: Bool?)
    case text(id: String, text: String, done: Bool, at: Double?, interrupted: Bool?)
    case thinking(id: String, text: String?, kind: String, label: String)
    case tool(id: String, name: String, summary: String, file: String?, edits: [TextEditItem]?, result: ToolResult?, kind: String, label: String)
    case permission(id: String, requestId: String, tool: String, kind: String, detail: String, reason: String?, allowSession: Bool, answered: Bool?)
    case question(id: String, requestId: String, questions: [Question], answered: Bool?)
    case compaction(id: String, status: String, preTokens: Int?, postTokens: Int?, error: String?)
    case result(id: String, durationMs: Double, isError: Bool, stopped: Bool?)
    case error(id: String, message: String)
    case notice(id: String, text: String, warning: Bool, stopsTurn: Bool?)
    case changes(id: String, files: [ChangedFileSummary])
    case handoff(id: String, fromAgent: AgentId, fromModel: String?, toAgent: AgentId, toModel: String?)
    case unknown(id: String, type: String)

    public var id: String {
        switch self {
        case .user(let id, _, _, _, _): return id
        case .text(let id, _, _, _, _): return id
        case .thinking(let id, _, _, _): return id
        case .tool(let id, _, _, _, _, _, _, _): return id
        case .permission(let id, _, _, _, _, _, _, _): return id
        case .question(let id, _, _, _): return id
        case .compaction(let id, _, _, _, _): return id
        case .result(let id, _, _, _): return id
        case .error(let id, _): return id
        case .notice(let id, _, _, _): return id
        case .changes(let id, _): return id
        case .handoff(let id, _, _, _, _): return id
        case .unknown(let id, _): return id
        }
    }
}

extension ThreadItem: Decodable {
    private enum CodingKeys: String, CodingKey {
        case type, id, text, at, steered, waiting, done, interrupted
        case kind, label, name, summary, file, edits, result
        case requestId, tool, detail, reason, allowSession, answered
        case questions, status, preTokens, postTokens, error
        case durationMs, isError, stopped, message, warning, stopsTurn, files
        case from, to, agent, model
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
        case "user":
            self = .user(
                id: id,
                text: try c.decodeIfPresent(String.self, forKey: .text) ?? "",
                at: try c.decodeIfPresent(Double.self, forKey: .at),
                steered: try c.decodeIfPresent(Bool.self, forKey: .steered),
                waiting: try c.decodeIfPresent(Bool.self, forKey: .waiting)
            )
        case "text":
            self = .text(
                id: id,
                text: try c.decodeIfPresent(String.self, forKey: .text) ?? "",
                done: try c.decodeIfPresent(Bool.self, forKey: .done) ?? false,
                at: try c.decodeIfPresent(Double.self, forKey: .at),
                interrupted: try c.decodeIfPresent(Bool.self, forKey: .interrupted)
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
                label: try c.decodeIfPresent(String.self, forKey: .label) ?? ""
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
    case status(busy: Bool)
    case started(model: String)
    case context(ContextReading?)
    case stopping(since: Double, unresponsive: Bool)
    case retry(attempt: Int, maxRetries: Int?, delayMs: Double, error: String)
    case unknown(kind: String)

    private enum CodingKeys: String, CodingKey {
        case kind, item, id, delta, label, ids, busy, model, reading, since, unresponsive, attempt, maxRetries, delayMs, error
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
            self = .status(busy: try c.decode(Bool.self, forKey: .busy))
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

public struct SpacePR: Codable, Sendable, Equatable {
    public let number: Int
    public let title: String
    public let url: String
    public let state: String
    public let draft: Bool
}

public struct Space: Codable, Sendable, Equatable {
    public let name: String
    public let root: String
    public let branch: String
    public let upstream: SpaceUpstream?
    public let changes: SpaceChanges?
    public let pr: SpacePR?
}

public struct ModelOption: Codable, Sendable, Equatable, Identifiable {
    public let value: String
    public let label: String
    public let description: String
    public let permissionModes: [PermissionMode]

    public var id: String { value }
}

public struct AgentInfo: Codable, Sendable, Equatable, Identifiable {
    public let id: AgentId
    public var name: String
    public var state: String
    public var problem: String?
    public var models: [ModelOption]
    public var features: [String]
}

public struct QueuedMessage: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let text: String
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

public struct CometSettings: Codable, Sendable, Equatable {
    public var threads: ThreadDefaults
    public var agents: [String: AgentDefaults]
}

// MARK: - Incoming Server Messages

public enum IncomingMessage: Sendable, Decodable {
    // Pre-auth remote bridge messages
    case remoteChallenge(nonce: String, serverId: String, hostname: String)
    case remotePairPending(confirmCode: String, expiresAt: Double)
    case remoteReady(deviceId: String, deviceName: String)
    case remoteRejected(reason: String)

    // Core Wire Protocol v1 messages
    case welcome(ok: Bool, protocolVersion: Int, coreVersion: String, hostname: String?, home: String?, reason: String?)
    case settings(CometSettings)
    case tabs(tabs: [TabInfo], active: String?)
    case recent(projects: [String])
    case agents([AgentInfo])
    case agentPatch(id: AgentId, state: String?, name: String?, problem: String?, models: [ModelOption]?)
    case projectSpace(project: String, space: Space?)
    case sessionHistory(tabId: String, items: [ThreadItem], context: ContextReading?)
    case sessionEvent(tabId: String, event: ThreadEvent)
    case queue(tabId: String, messages: [QueuedMessage], held: Bool)
    case tabTitle(tabId: String, title: String)
    case tabMode(tabId: String, permissionMode: PermissionMode)
    case threadBranch(tabId: String, branch: String?)
    case fsEntries(path: String, parent: String?, home: String, entries: [FsEntry], error: String?, reqId: String?)
    case error(message: String, detail: String?, reqId: String?)
    case notice(message: String)
    case unknown(type: String)

    private enum CodingKeys: String, CodingKey {
        case type, nonce, serverId, hostname, confirmCode, expiresAt, deviceId, deviceName, reason
        case ok, `protocol`, coreVersion, home
        case settings, tabs, active, projects, agents
        case id, state, name, problem, models
        case project, part, value
        case tabId, items, context, event, messages, held, title, permissionMode, branch
        case path, parent, entries, error, reqId, message, detail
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
            self = .agentPatch(
                id: try c.decode(AgentId.self, forKey: .id),
                state: try c.decodeIfPresent(String.self, forKey: .state),
                name: try c.decodeIfPresent(String.self, forKey: .name),
                problem: try c.decodeIfPresent(String.self, forKey: .problem),
                models: try c.decodeIfPresent([ModelOption].self, forKey: .models)
            )
        case "project":
            let part = try c.decode(String.self, forKey: .part)
            let proj = try c.decode(String.self, forKey: .project)
            if part == "space" {
                self = .projectSpace(project: proj, space: try c.decodeIfPresent(Space.self, forKey: .value))
            } else {
                self = .unknown(type: "project.\(part)")
            }
        case "session.history":
            self = .sessionHistory(
                tabId: try c.decode(String.self, forKey: .tabId),
                items: try c.decode([ThreadItem].self, forKey: .items),
                context: try c.decodeIfPresent(ContextReading.self, forKey: .context)
            )
        case "session.event":
            self = .sessionEvent(
                tabId: try c.decode(String.self, forKey: .tabId),
                event: try c.decode(ThreadEvent.self, forKey: .event)
            )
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
        case "fs.entries":
            self = .fsEntries(
                path: try c.decode(String.self, forKey: .path),
                parent: try c.decodeIfPresent(String.self, forKey: .parent),
                home: try c.decode(String.self, forKey: .home),
                entries: try c.decode([FsEntry].self, forKey: .entries),
                error: try c.decodeIfPresent(String.self, forKey: .error),
                reqId: try c.decodeIfPresent(String.self, forKey: .reqId)
            )
        case "error":
            self = .error(
                message: try c.decode(String.self, forKey: .message),
                detail: try c.decodeIfPresent(String.self, forKey: .detail),
                reqId: try c.decodeIfPresent(String.self, forKey: .reqId)
            )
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

    public static func hello(appVersion: String = "0.1.0-beta") throws -> String {
        struct Payload: Encodable {
            let type = "hello"
            let `protocol` = CometProtocol.version
            let minProtocol = CometProtocol.minVersion
            let appVersion: String
            let features: [String] = []
        }
        return try encodeEncodable(Payload(appVersion: appVersion))
    }

    public static func tabsSave(tabs: [TabInfo], active: String?) throws -> String {
        struct Payload: Encodable {
            let type = "tabs.save"
            let tabs: [TabInfo]
            let active: String?
        }
        return try encodeEncodable(Payload(tabs: tabs, active: active))
    }

    public static func sessionSend(tabId: String, text: String, followUp: FollowUp? = nil) throws -> String {
        struct Payload: Encodable {
            let type = "session.send"
            let tabId: String
            let text: String
            let followUp: FollowUp?
        }
        return try encodeEncodable(Payload(tabId: tabId, text: text, followUp: followUp))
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

    public static func projectGet(project: String, part: String = "space") throws -> String {
        try encodeJSON(["type": "project.get", "project": project, "part": part])
    }

    public static func fsList(path: String? = nil, reqId: String? = nil) throws -> String {
        struct Payload: Encodable {
            let type = "fs.list"
            let path: String?
            let reqId: String?
        }
        return try encodeEncodable(Payload(path: path, reqId: reqId))
    }

    public static func threadClear(tabId: String) throws -> String {
        try encodeJSON(["type": "thread.clear", "tabId": tabId])
    }

    public static func threadRename(tabId: String, title: String) throws -> String {
        try encodeJSON(["type": "thread.rename", "tabId": tabId, "title": title])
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

    private static func encodeJSON(_ dict: [String: String]) throws -> String {
        try encodeEncodable(dict)
    }

    private static func encodeEncodable<T: Encodable>(_ value: T) throws -> String {
        let data = try JSONEncoder().encode(value)
        return String(decoding: data, as: UTF8.self)
    }
}
