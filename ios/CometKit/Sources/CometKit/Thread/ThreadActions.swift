import Foundation

// What the user can do with a thread and with their own messages in it, by the Mac app's rules: `session_menu.rs`,
// `message_actions` in `thread_view.rs`, and `rewind.rs`.
public struct ThreadActions: Sendable, Equatable {
    public let sessionId: String
    public let rename: Bool
    public let fork: Bool
    public let delete: Bool
}

public struct MessageActions: Sendable, Equatable {
    public enum Rewind: Sendable, Equatable {
        case ready
        // The core refuses a rewind while the agent or a delegated task works.
        case afterStop
    }

    public let fork: Bool
    // Nil for an agent that cannot rewind.
    public let rewind: Rewind?
}

public struct RewindQuestion: Sendable, Equatable {
    public struct Restore: Sendable, Equatable {
        public let label: String
        public let detail: String
    }

    public let explanation: String
    // Nil where nothing can put the files back.
    public let restore: Restore?
    // The commands and the subagents that end with the messages.
    public let stops: [String]
}

extension AgentInfo {
    func can(_ feature: String) -> Bool { features.contains(feature) }
}

extension ThreadActions {
    init(sessionId: String, agent: AgentInfo?) {
        func can(_ feature: String) -> Bool { agent?.can(feature) == true }
        self.init(sessionId: sessionId, rename: can("rename"), fork: can("fork"), delete: can("delete"))
    }
}

extension TabSessionState {
    // A message from before the last handoff went to another agent, so this one cannot go back to it.
    func messageActions(_ id: String, agent: AgentInfo?) -> MessageActions? {
        guard let agent, !isBeforeHandoff(id) else { return nil }
        let rewind: MessageActions.Rewind? = agent.can("rewind") ? (canStop ? .afterStop : .ready) : nil
        return agent.can("fork") || rewind != nil ? MessageActions(fork: agent.can("fork"), rewind: rewind) : nil
    }

    func rewindQuestion(_ id: String, agent: AgentInfo?, name: String, inGitRepo: Bool) -> RewindQuestion {
        func can(_ feature: String) -> Bool { agent?.can(feature) == true }
        let native = can("native-restore-files")
        let restore: RewindQuestion.Restore? = if can("restore-files") && (native || inGitRepo) {
            native
                ? .init(label: "Restore files \(name) changed since", detail: "Changes from commands it ran stay.")
                : .init(label: "Restore files to before this message", detail: "Reverts uncommitted changes in this folder to its Git checkpoint.")
        } else {
            nil
        }
        // An agent that rewinds live keeps its session, unless the thread starts over. The core refuses a rewind while a
        // delegated task runs, so a rewind never ends one.
        let stops = can("live-rewind") && !isInFirstTurn(id)
            ? [] : background.map(\.label) + subagents.filter { $0.agent == nil && $0.isRunning }.map(\.description)
        return RewindQuestion(
            explanation: "\(name) forgets this message and everything after it. The message goes back in the message box, so you can change it and send it again.",
            restore: restore, stops: stops
        )
    }

    private func isBeforeHandoff(_ id: String) -> Bool {
        guard let handoff = items.lastIndex(where: { if case .handoff = $0 { true } else { false } }) else { return false }
        return items[..<handoff].contains { $0.id == id }
    }

    // While the Mac still holds older items, the first item here does not start the thread.
    private func isInFirstTurn(_ id: String) -> Bool {
        older == nil && items.prefix { if case .result = $0 { false } else { true } }.contains { $0.id == id }
    }
}
