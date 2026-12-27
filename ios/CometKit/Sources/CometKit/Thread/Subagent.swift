import Foundation

public enum SubagentState: Sendable {
    case needsYou
    case running
    case done
    case failed
    case stopped

    public var label: String {
        switch self {
        case .needsYou: "Needs you"
        case .running: "Running"
        case .done: "Done"
        case .failed: "Failed"
        case .stopped: "Stopped"
        }
    }
}

public struct Subagent: Sendable, Equatable, Identifiable, Decodable {
    public let id: String
    // The subagent that started it. Nil for one the thread started.
    public var parentId: String?
    public var description: String
    public var type: String?
    // The agent a task was handed to, which may be one the phone does not know. An agent's own subagent names none.
    public var agent: String?
    public var model: String?
    public var effort: String?
    public var role: String?
    // Set only for a task in a worktree of its own.
    public var dir: String?
    public var branch: String?
    public var status: String
    // The words of the question it waits on, or the tool it asks to run.
    public var asks: String?
    public var startedAt: Double
    public var endedAt: Double?
    public var summary: String?
    public var toolUses = 0
    public var prompt: String?
    // Nil for a task of an earlier turn until it loads.
    public var items: [ThreadItem]?

    public var isRunning: Bool { status == "running" }

    // A status the phone does not know reads as stopped, as the Mac app reads it.
    public var state: SubagentState {
        switch status {
        case _ where asks != nil: .needsYou
        case "running": .running
        case "completed": .done
        case "failed": .failed
        default: .stopped
        }
    }

    // Whose mark it shows. Nil for an agent the phone does not know.
    public func mark(in tab: TabInfo) -> AgentId? {
        agent.map(AgentId.init) ?? tab.agent
    }

    var isRunningTask: Bool { agent != nil && isRunning }

    // Nil for one that ended at a time the core does not know, as when Comet quit during its run.
    func elapsed(now: Date) -> String? {
        (endedAt ?? (isRunning ? now.timeIntervalSince1970 * 1000 : nil)).map { ThreadLine.duration(ms: $0 - startedAt) }
    }

    public func statusLine(now: Date) -> String {
        [state.label, elapsed(now: now)].compactMap { $0 }.joined(separator: " · ")
    }

    // What the subagent did and said, the messages it got after its task, the reports of its own tasks, and the turns
    // it started itself. Nothing else is a step.
    public var steps: [ThreadItem] {
        (items ?? []).filter {
            switch $0 {
            case .text, .thinking, .tool, .error, .user, .taskReport, .selfStarted: true
            default: false
            }
        }
    }

    // What its steps end with: what it asks or does now, or how it ended if no step says so.
    public var ending: String? {
        if let asks { return "Asks: \(asks)" }
        let told = steps.contains {
            switch $0 {
            case .text, .error: true
            default: false
            }
        }
        return isRunning || !told ? summary : nil
    }

    mutating func put(_ next: [ThreadItem], toolUses: Int?) {
        for item in next {
            if let index = items?.firstIndex(where: { $0.id == item.id }) {
                items?[index] = item
            } else {
                items?.append(item)
            }
        }
        if let toolUses { self.toolUses = toolUses }
    }

    // Stands in for the core in demo mode.
    mutating func stop() {
        status = "stopped"
        asks = nil
        endedAt = Date().timeIntervalSince1970 * 1000
    }
}

extension String {
    // Its words on one line, as the Mac app's `format::one_line` puts them.
    public var oneLine: String {
        split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
}

public struct BackgroundCommand: Sendable, Equatable, Identifiable, Decodable {
    public let id: String
    public let label: String
    public let startedAt: Double
    public let canStop: Bool

    public init(id: String, label: String, startedAt: Double, canStop: Bool = true) {
        self.id = id
        self.label = label
        self.startedAt = startedAt
        self.canStop = canStop
    }

    private enum CodingKeys: String, CodingKey { case id, label, startedAt, canStop }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try c.decode(String.self, forKey: .id), label: try c.decode(String.self, forKey: .label),
            startedAt: try c.decode(Double.self, forKey: .startedAt), canStop: try c.decodeIfPresent(Bool.self, forKey: .canStop) ?? true)
    }

    public func elapsed(now: Date) -> String {
        ThreadLine.duration(ms: now.timeIntervalSince1970 * 1000 - startedAt)
    }
}
