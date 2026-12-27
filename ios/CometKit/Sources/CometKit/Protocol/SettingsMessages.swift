import Foundation

public struct ProjectSettings: Codable, Sendable, Equatable {
    public var name: String?
    public var color: String?
    public var icon: String?

    public init(name: String? = nil, color: String? = nil, icon: String? = nil) {
        self.name = name
        self.color = color
        self.icon = icon
    }
}

// What a change does to a field the core can also clear.
public enum PatchField: Sendable, Equatable {
    case keep
    case set(String)
    case clear

    public init(_ value: String?) {
        self = value.map(PatchField.set) ?? .clear
    }

    fileprivate func applied(to saved: String?) -> String? {
        switch self {
        case .keep: saved
        case .set(let value): value
        case .clear: nil
        }
    }

    // The core reads a missing field as no change, and only an explicit null as cleared.
    fileprivate var json: JSONValue? {
        switch self {
        case .keep: nil
        case .set(let value): .string(value)
        case .clear: .null
        }
    }
}

// One change to the settings the core holds, as `SettingsChange` in `protocol/src/index.ts`.
public enum SettingsChange: Sendable, Equatable {
    case threads(agent: AgentId? = nil, followUp: FollowUp? = nil)
    case agent(AgentId, model: String? = nil, effort: PatchField = .keep, permissionMode: PermissionMode? = nil)
    // Only a core that lists `project-merge` may get one. An older core reads it as an empty `settings` and clears the
    // project's settings.
    case project(String, name: PatchField = .keep, color: PatchField = .keep, icon: PatchField = .keep)

    fileprivate var json: JSONValue {
        func object(_ fields: [String: JSONValue?]) -> JSONValue { .object(fields.compactMapValues { $0 }) }
        return switch self {
        case .threads(let agent, let followUp):
            object(["threads": object(["agent": agent.map { .string($0.rawValue) }, "followUp": followUp.map { .string($0.rawValue) }])])
        case .agent(let id, let model, let effort, let mode):
            object(["agent": object([
                "id": .string(id.rawValue),
                "defaults": object(["model": model.map { .string($0) }, "effort": effort.json, "permissionMode": mode.map { .string($0.rawValue) }]),
            ])])
        case .project(let dir, let name, let color, let icon):
            object(["project": object(["dir": .string(dir), "merge": object(["name": name.json, "color": color.json, "icon": icon.json])])])
        }
    }
}

extension OutboundMessage {
    public static func settingsUpdate(_ change: SettingsChange, reqId: String? = nil) throws -> String {
        struct Payload: Encodable {
            let type = "settings.update"
            let change: JSONValue
            let reqId: String?
        }
        return try encodeEncodable(Payload(change: change.json, reqId: reqId))
    }

    public static func agentInstall(_ id: AgentId) throws -> String { try encodeJSON(["type": "agent.install", "agent": id.rawValue]) }
    public static func agentUpdate(_ id: AgentId) throws -> String { try encodeJSON(["type": "agent.update", "agent": id.rawValue]) }
    public static func agentCancel(_ id: AgentId) throws -> String { try encodeJSON(["type": "agent.cancel", "agent": id.rawValue]) }
}

extension CometSettings {
    // As the core's `updateSettings`.
    mutating func apply(_ change: SettingsChange) {
        switch change {
        case .threads(let agent, let followUp):
            threads.agent = agent ?? threads.agent
            threads.followUp = followUp ?? threads.followUp
        case .agent(let id, let model, let effort, let mode):
            guard var defaults = agents[id.rawValue] else { return }
            defaults.model = model ?? defaults.model
            defaults.effort = effort.applied(to: defaults.effort)
            defaults.permissionMode = mode ?? defaults.permissionMode
            agents[id.rawValue] = defaults
        case .project(let dir, let name, let color, let icon):
            let saved = projects[dir] ?? ProjectSettings()
            projects[dir] = ProjectSettings(name: name.applied(to: saved.name), color: color.applied(to: saved.color), icon: icon.applied(to: saved.icon))
        }
    }
}
