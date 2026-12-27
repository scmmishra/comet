import Foundation

// The skills of one repo, as the Mac's `skill_groups`: by repo, in name order, with the ones made by hand last.
public struct SkillGroup: Sendable, Equatable, Identifiable {
    // Nil for the skills made by hand, which Comet does not change.
    public let source: String?
    public let skills: [SkillListing]

    public var id: String { source ?? "" }

    public static func groups(_ skills: [SkillListing]) -> [SkillGroup] {
        let bySource = Dictionary(grouping: skills, by: \.source)
        let sources = bySource.keys.compactMap(\.self).sorted().map(Optional.some) + [nil]
        return sources.compactMap { source in
            bySource[source].map { SkillGroup(source: source, skills: $0.sorted { $0.name < $1.name }) }
        }
    }
}

// What the user types to install something. It stays until the core installed it, so a refused one can be put right.
public struct SourceDraft: Sendable, Equatable {
    public var text = ""
    private var asked: String?

    public init() {}

    public var isReady: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    public var isRunning: Bool { asked != nil }

    public mutating func sent(_ reqId: String?) {
        asked = reqId
    }

    // A list with no items is one a lost connection cleared, and then the core may never have had the request.
    public mutating func follow<Item>(_ list: ManagedList<Item>) {
        guard let sent = asked, !list.runs(sent) else { return }
        asked = nil
        if list.failure(of: sent) == nil, list.items != nil { text = "" }
    }
}

extension CometStore {
    public func loadSkills() {
        guard !demoMode else { return }
        sendOutbound { try OutboundMessage.skillsGet() }
    }

    // A repo as `owner/repo` or a URL. `owner/repo@skill` installs one skill of it.
    @discardableResult
    public func addSkills(_ source: String) -> String? {
        let source = source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !source.isEmpty else { return nil }
        return change(\.skillLibrary, source, doing: "Installing \(source)…") { try OutboundMessage.skillAdd(source: source, reqId: $0) }
    }

    // Adds a skill to one more agent, from the repo it came from.
    public func linkSkill(_ skill: SkillListing, to agent: AgentId) {
        guard let source = skill.source else { return }
        change(\.skillLibrary, skill.name, doing: "Adding \(skill.name) to \(agentName(agent))…") {
            try OutboundMessage.skillLink(name: skill.name, source: source, agent: agent, reqId: $0)
        }
    }

    public func removeSkills(_ skills: [SkillListing]) {
        let names = skills.map(\.name)
        let what = names.count == 1 ? names[0] : "\(names.count) skills"
        change(\.skillLibrary, what, doing: "Removing \(what)…") { try OutboundMessage.skillRemove(names: names, reqId: $0) }
    }

    // The skills from one repo, or all of them.
    public func updateSkills(from source: String? = nil) {
        change(\.skillLibrary, source ?? "", doing: source.map { "Updating the skills from \($0)…" } ?? "Updating the skills…") {
            try OutboundMessage.skillsUpdate(source: source, reqId: $0)
        }
    }
}
