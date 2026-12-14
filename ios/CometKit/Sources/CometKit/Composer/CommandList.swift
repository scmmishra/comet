import Foundation

public enum CommandSuggestion: Sendable, Equatable {
    // Commands Comet runs itself, as the Mac app's `COMET_COMMANDS`. They never go to the agent as text.
    case comet(CometCommand)
    case skill(Skill)

    public var name: String {
        switch self {
        case .comet(let command): command.rawValue
        case .skill(let skill): skill.name
        }
    }

    public var description: String {
        switch self {
        case .comet(let command): command.description
        case .skill(let skill): skill.description
        }
    }
}

public enum CometCommand: String, Sendable, CaseIterable {
    case model
    case clear

    public var description: String {
        switch self {
        case .model: "Switch the model for this thread"
        case .clear: "Start a fresh session; the thread starts empty"
        }
    }
}

public struct CommandSection: Sendable, Equatable {
    public let title: String
    public let commands: [CommandSuggestion]

    public init(title: String, commands: [CommandSuggestion]) {
        self.title = title
        self.commands = commands
    }
}

public enum CommandList {
    public static let cometSection = "Comet"

    // An empty query lists every command in the core's order, under its group. Typing ranks them as the Mac app's
    // `triggers::match_commands` does: names that start with the query, then names that hold it, then descriptions.
    public static func sections(commands: [CometCommand], skills: [Skill], query: String, projectName: String) -> [CommandSection] {
        let all = commands.map(CommandSuggestion.comet) + skills.map(CommandSuggestion.skill)
        let matched = match(all, query: query)
        guard query.isEmpty else { return matched.isEmpty ? [] : [CommandSection(title: "", commands: matched)] }
        var sections: [CommandSection] = []
        for command in matched {
            let title = switch command {
            case .comet: cometSection
            case .skill(let skill): skill.ownProject ? projectName : skill.group
            }
            if sections.last?.title == title {
                sections[sections.count - 1] = CommandSection(title: title, commands: sections[sections.count - 1].commands + [command])
            } else {
                sections.append(CommandSection(title: title, commands: [command]))
            }
        }
        return sections
    }

    static func match(_ commands: [CommandSuggestion], query: String) -> [CommandSuggestion] {
        var seen = Set<String>()
        let ranked = commands.enumerated().compactMap { index, command -> (Int, Int, CommandSuggestion)? in
            guard seen.insert(command.name).inserted else { return nil }
            if query.isEmpty || command.name.range(of: query, options: [.anchored, .caseInsensitive, .diacriticInsensitive, .widthInsensitive]) != nil {
                return (0, index, command)
            }
            if command.name.range(of: query, options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive]) != nil {
                return (1, index, command)
            }
            if command.description.range(of: query, options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive]) != nil {
                return (2, index, command)
            }
            return nil
        }
        return ranked.sorted { ($0.0, $0.1) < ($1.0, $1.1) }.map(\.2)
    }
}
