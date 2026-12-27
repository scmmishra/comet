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
}
