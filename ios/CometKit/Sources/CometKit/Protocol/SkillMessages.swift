import Foundation

// A skill in the user's global skill folders. `Skill` is one an agent offers in a thread.
public struct SkillListing: Decodable, Sendable, Equatable, Identifiable {
    public let name: String
    public let description: String
    // The repo it was installed from. Nil for a skill made by hand.
    public let source: String?
    public let path: String
    // The agents that load it. One the app does not know is left out.
    public let agents: [AgentId]

    public var id: String { path }

    private enum CodingKeys: String, CodingKey {
        case name, description, source, path, agents
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        description = try c.decode(String.self, forKey: .description)
        source = try c.decodeIfPresent(String.self, forKey: .source)
        path = try c.decode(String.self, forKey: .path)
        agents = try c.decode([String].self, forKey: .agents).compactMap(AgentId.init)
    }
}

extension OutboundMessage {
    public static func skillsGet() throws -> String {
        try encodeJSON(["type": "skills.get"])
    }

    public static func skillAdd(source: String, reqId: String) throws -> String {
        try encodeJSON(["type": "skill.add", "source": source, "reqId": reqId])
    }

    public static func skillLink(name: String, source: String, agent: AgentId, reqId: String) throws -> String {
        try encodeJSON(["type": "skill.link", "name": name, "source": source, "agent": agent.rawValue, "reqId": reqId])
    }

    public static func skillRemove(names: [String], reqId: String) throws -> String {
        struct Payload: Encodable {
            let type = "skill.remove"
            let names: [String]
            let reqId: String
        }
        return try encodeEncodable(Payload(names: names, reqId: reqId))
    }

    public static func skillsUpdate(source: String?, reqId: String) throws -> String {
        try encodeJSON(["type": "skills.update", "source": source, "reqId": reqId].compactMapValues { $0 })
    }
}
