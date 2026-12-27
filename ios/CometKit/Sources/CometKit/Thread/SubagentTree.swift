import Foundation

public struct SubagentNode: Identifiable, Equatable {
    // Deeper subagents show at this level too.
    private static let deepest = 3

    public let subagent: Subagent
    public let level: Int
    public let children: [SubagentNode]

    public var id: String { subagent.id }
    // Whether its children set in from it.
    public var indents: Bool { level < Self.deepest }

    fileprivate init(_ subagent: Subagent, level: Int, under: [String?: [Subagent]]) {
        self.subagent = subagent
        self.level = level
        children = (under[subagent.id] ?? []).map { SubagentNode($0, level: min(level + 1, Self.deepest), under: under) }
    }
}

extension [Subagent] {
    // Those `parent` started, or the roots, each with the ones it started, in the order of the list. One whose parent
    // is not in the list is a root.
    public func tree(under parent: String? = nil) -> [SubagentNode] {
        let ids = Set(map(\.id))
        let under = Dictionary(grouping: self) { $0.parentId.flatMap { ids.contains($0) ? $0 : nil } }
        return (under[parent] ?? []).map { SubagentNode($0, level: 0, under: under) }
    }

    public var heading: String {
        let running = count { $0.state == .running }
        return ["Subagents", needYou, running > 0 ? "\(running.formatted()) running" : nil].compactMap { $0 }.joined(separator: " · ")
    }

    public var needYou: String? {
        let asking = count { $0.state == .needsYou }
        return asking > 0 ? "\(asking.formatted()) \(asking == 1 ? "needs" : "need") you" : nil
    }
}

extension [SubagentNode] {
    // Every subagent in the trees.
    public var all: [Subagent] {
        flatMap { [$0.subagent] + $0.children.all }
    }
}
