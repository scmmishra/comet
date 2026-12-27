import Foundation

public struct PluginSetting: Decodable, Sendable, Equatable, Identifiable {
    public enum Kind: Sendable, Equatable {
        case string
        case text
        case boolean
        case select([String])
        // A kind of a newer core.
        case unknown
    }

    public let key: String
    public let title: String
    public let description: String?
    public let required: Bool
    public let type: Kind

    public var id: String { key }

    private enum CodingKeys: String, CodingKey {
        case key, title, description, required, type, options
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        key = try c.decode(String.self, forKey: .key)
        title = try c.decode(String.self, forKey: .title)
        description = try c.decodeIfPresent(String.self, forKey: .description)
        required = try c.decodeIfPresent(Bool.self, forKey: .required) ?? false
        type = switch try c.decode(String.self, forKey: .type) {
        case "string": .string
        case "text": .text
        case "boolean": .boolean
        case "select": .select(try c.decode([String].self, forKey: .options))
        default: .unknown
        }
    }
}

// A plugin on the Mac, as Settings lists it.
public struct PluginListing: Decodable, Sendable, Equatable, Identifiable {
    public enum Kind: String, Sendable {
        case installed, linked, local, unknown
    }

    public let name: String
    public let kind: Kind
    public let source: String?
    public let title: String?
    public let version: String?
    public let description: String?
    // Why it cannot run.
    public let error: String?
    // The newer version.
    public let update: String?
    public let everywhere: Bool
    public let projects: [String]
    public let settings: [PluginSetting]
    public let values: [String: JSONValue]
    // The keys of the required settings with no value.
    public let missing: [String]

    public var id: String { name }

    private enum CodingKeys: String, CodingKey {
        case name, kind, source, title, version, description, error, update, everywhere, projects, settings, values, missing
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        kind = Kind(rawValue: try c.decode(String.self, forKey: .kind)) ?? .unknown
        source = try c.decodeIfPresent(String.self, forKey: .source)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        version = try c.decodeIfPresent(String.self, forKey: .version)
        description = try c.decodeIfPresent(String.self, forKey: .description)
        error = try c.decodeIfPresent(String.self, forKey: .error)
        update = try c.decodeIfPresent(String.self, forKey: .update)
        everywhere = try c.decode(Bool.self, forKey: .everywhere)
        projects = try c.decode([String].self, forKey: .projects)
        settings = try c.decode([PluginSetting].self, forKey: .settings)
        values = try c.decode([String: JSONValue].self, forKey: .values)
        missing = try c.decode([String].self, forKey: .missing)
    }

    public var shownName: String { title ?? name }

    // Comet does not change a plugin the user wrote in its own folder.
    public var canRemove: Bool { kind == .installed || kind == .linked }

    public func text(_ key: String) -> String? {
        if case .string(let value) = values[key] { value } else { nil }
    }

    public func isOn(_ key: String) -> Bool { values[key] == .bool(true) }

    // What a row says of it: what stops it first, else where it runs.
    public var summary: String {
        if error != nil { return "Cannot run" }
        if !missing.isEmpty { return "Needs setup" }
        if everywhere { return "Everywhere" }
        return switch projects.count {
        case 0: "Off"
        case 1: "1 project"
        default: "\(projects.count) projects"
        }
    }

    // Words as the Mac app's `settings::plugin_section` puts them.
    public var origin: String? {
        switch kind {
        case .installed: "Installed from \(source ?? "?")"
        case .linked: "Linked to \(source ?? "?")"
        case .local: "Made by hand in ~/.comet/plugins. Comet does not change it."
        case .unknown: nil
        }
    }
}

extension OutboundMessage {
    public static func pluginsGet() throws -> String {
        try encodeJSON(["type": "plugins.get"])
    }

    public static func pluginAdd(source: String, reqId: String) throws -> String {
        try encodeJSON(["type": "plugin.add", "source": source, "reqId": reqId])
    }

    public static func pluginRemove(_ name: String, reqId: String) throws -> String {
        try encodeJSON(["type": "plugin.remove", "name": name, "reqId": reqId])
    }

    public static func pluginsUpdate(names: [String], reqId: String) throws -> String {
        struct Payload: Encodable {
            let type = "plugins.update"
            let names: [String]
            let reqId: String
        }
        return try encodeEncodable(Payload(names: names, reqId: reqId))
    }

    // With no project, it is everywhere.
    public static func pluginToggle(_ name: String, on: Bool, project: String?, reqId: String) throws -> String {
        struct Payload: Encodable {
            let type = "plugin.toggle"
            let name: String
            let on: Bool
            let project: String?
            let reqId: String
        }
        return try encodeEncodable(Payload(name: name, on: on, project: project, reqId: reqId))
    }

    public static func pluginSetting(_ name: String, key: String, value: JSONValue, reqId: String) throws -> String {
        struct Payload: Encodable {
            let type = "plugin.setting"
            let name: String
            let key: String
            let value: JSONValue
            let reqId: String
        }
        return try encodeEncodable(Payload(name: name, key: key, value: value, reqId: reqId))
    }
}
