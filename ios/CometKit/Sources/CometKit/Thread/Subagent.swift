import Foundation

public enum SubagentState: Sendable, Equatable {
    case running
    case done
    case failed
    case stopped

    // A status the phone does not know reads as stopped, as the Mac app's `cards::status` reads it.
    init(status: String) {
        switch status {
        case "running": self = .running
        case "completed": self = .done
        case "failed": self = .failed
        default: self = .stopped
        }
    }

    public var label: String {
        switch self {
        case .running: "Running"
        case .done: "Done"
        case .failed: "Failed"
        case .stopped: "Stopped"
        }
    }
}

public struct Subagent: Sendable, Equatable, Identifiable, Decodable {
    public let id: String
    public var description: String
    public var type: String?
    public var agent: AgentId?
    public var model: String?
    public var state: SubagentState
    public var startedAt: Double
    public var endedAt: Double?
    public var summary: String?
    public var toolUses: Int
    public var prompt: String?
    // Empty in a `subagent.meta` event, which carries everything else.
    public var items: [ThreadItem]

    public init(
        id: String, description: String, type: String? = nil, agent: AgentId? = nil, model: String? = nil, state: SubagentState, startedAt: Double,
        endedAt: Double? = nil, summary: String? = nil, toolUses: Int = 0, prompt: String? = nil, items: [ThreadItem] = []
    ) {
        self.id = id
        self.description = description
        self.type = type
        self.agent = agent
        self.model = model
        self.state = state
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.summary = summary
        self.toolUses = toolUses
        self.prompt = prompt
        self.items = items
    }

    private enum CodingKeys: String, CodingKey {
        case id, description, type, agent, model, status, startedAt, endedAt, summary, toolUses, prompt, items
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        description = try c.decodeIfPresent(String.self, forKey: .description) ?? ""
        type = try c.decodeIfPresent(String.self, forKey: .type)
        agent = try? c.decodeIfPresent(AgentId.self, forKey: .agent)
        model = try c.decodeIfPresent(String.self, forKey: .model)
        state = SubagentState(status: try c.decodeIfPresent(String.self, forKey: .status) ?? "")
        startedAt = try c.decode(Double.self, forKey: .startedAt)
        endedAt = try c.decodeIfPresent(Double.self, forKey: .endedAt)
        summary = try c.decodeIfPresent(String.self, forKey: .summary)
        toolUses = try c.decodeIfPresent(Int.self, forKey: .toolUses) ?? 0
        prompt = try c.decodeIfPresent(String.self, forKey: .prompt)
        items = try c.decodeIfPresent([ThreadItem].self, forKey: .items) ?? []
    }

    // A task another agent was handed. An agent's own subagent names no agent.
    var isRunningTask: Bool {
        agent != nil && state == .running
    }

    public func elapsed(now: Date) -> String {
        ThreadLine.duration(ms: (endedAt ?? now.timeIntervalSince1970 * 1000) - startedAt)
    }

    // The line under the title of the Mac app's `cards::subagent_detail`.
    public func facts(agentName: (AgentId) -> String, now: Date) -> String {
        let runsOn = agent.map { ([agentName($0)] + [model].compactMap { $0 }).joined(separator: " ") }
        let toolUses = toolUses > 0 ? "\(toolUses) tool \(toolUses == 1 ? "use" : "uses")" : nil
        return [runsOn, type, state.label, elapsed(now: now), toolUses].compactMap { $0 }.joined(separator: " · ")
    }

    // A tool or a thought shows as its label and a text as markdown. Nothing else is a step.
    public var steps: [ThreadItem] {
        items.filter {
            switch $0 {
            case .text, .thinking, .tool: true
            default: false
            }
        }
    }

    mutating func takeMeta(_ meta: Subagent) {
        let items = items
        self = meta
        self.items = items
    }

    mutating func put(_ next: [ThreadItem], toolUses: Int?) {
        for item in next {
            if let index = items.firstIndex(where: { $0.id == item.id }) {
                items[index] = item
            } else {
                items.append(item)
            }
        }
        if let toolUses { self.toolUses = toolUses }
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

    public init(id: String, label: String, startedAt: Double) {
        self.id = id
        self.label = label
        self.startedAt = startedAt
    }

    public func elapsed(now: Date) -> String {
        ThreadLine.duration(ms: now.timeIntervalSince1970 * 1000 - startedAt)
    }
}
