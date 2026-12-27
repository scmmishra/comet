import Foundation

// One row of a project's commands: a command, or the commands that share a group and run together. The rules are the
// Mac app's `commands_card::entries` and `group_run`.
public enum CommandEntry: Sendable, Equatable, Identifiable {
    case command(CommandInfo)
    case group(name: String, members: [CommandInfo])

    public static func entries(_ commands: [CommandInfo]) -> [CommandEntry] {
        var out: [CommandEntry] = []
        for command in commands {
            guard let group = command.group else {
                out.append(.command(command))
                continue
            }
            if let index = out.firstIndex(where: { if case .group(group, _) = $0 { true } else { false } }),
               case .group(_, let members) = out[index]
            {
                out[index] = .group(name: group, members: members + [command])
            } else {
                out.append(.group(name: group, members: [command]))
            }
        }
        return out
    }

    public var id: String {
        switch self {
        case .command(let command): "command-\(command.id)"
        case .group(let name, _): "group-\(name)"
        }
    }

    public var name: String {
        switch self {
        case .command(let command): command.name
        case .group(let name, _): name
        }
    }

    public var ids: [String] {
        switch self {
        case .command(let command): [command.id]
        case .group(_, let members): members.map(\.id)
        }
    }

    // A group runs while any member runs, and shows the first failure.
    public var run: CommandRun {
        switch self {
        case .command(let command):
            return command.run
        case .group(_, let members):
            if members.contains(where: { $0.run == .running }) { return .running }
            if let failed = members.first(where: { if case .failed = $0.run { true } else { false } }) { return failed.run }
            return members.allSatisfy { $0.run == .exited } ? .exited : .idle
        }
    }

    public var commandLine: String {
        switch self {
        case .command(let command): command.command
        case .group(_, let members): members.map(\.command).joined(separator: " · ")
        }
    }
}
