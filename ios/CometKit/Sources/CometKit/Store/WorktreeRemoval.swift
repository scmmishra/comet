import Foundation

// What goes with a worktree, as the core counted it. A count it leaves out is one Git could not give, not zero.
public struct WorktreeLosses: Decodable, Sendable, Equatable {
    private static let reposNamed = 3

    public let uncommitted: Int?
    public let ignored: Bool
    public let branch: String?
    public let commits: Int?
    public let repos: [String]?

    // The Mac's `Removal::words`.
    public func words(place: String) -> String {
        "Comet deletes \(place) and closes this tab." + lostCommits + lostFiles + lostRepos
    }

    private var lostCommits: String {
        if let branch { return " The branch \(branch) stays." }
        guard let commits else { return " Comet could not check for commits that no branch or tag has. Any it has will be lost." }
        return commits == 0 ? "" : " \(Self.count(commits, "commit")) that no branch or tag has will be lost."
    }

    private var lostFiles: String {
        let files = switch uncommitted {
        case nil: " Comet could not check what is uncommitted in it. All of it will be lost, files that Git ignores included."
        case 0: ""
        case let files?: " Uncommitted work in \(Self.count(files, "file")) will be lost."
        }
        return ignored ? files + " Files that Git ignores, such as .env files, go too." : files
    }

    private var lostRepos: String {
        let repos = repos ?? [], more = repos.count - Self.reposNamed
        let named = repos.prefix(Self.reposNamed).joined(separator: ", ") + (more > 0 ? " and \(more) more" : "")
        return switch repos.count {
        case 0: ""
        case 1: " The repo in \(named) goes too, with its commits."
        default: " \(repos.count) repos inside it go too, with their commits: \(named)."
        }
    }

    private static func count(_ count: Int, _ one: String) -> String {
        "\(count.formatted(.number.locale(Locale(identifier: "en_US")))) \(one)\(count == 1 ? "" : "s")"
    }
}

// The worktree the user asked to remove, from the question of what is lost to the core's answer that it is gone.
public struct WorktreeRemoval: Sendable, Equatable {
    public enum Phase: Sendable, Equatable {
        case checking(reqId: String)
        case asking(WorktreeLosses)
        case removing(reqId: String)
    }

    public let tabId: String
    public internal(set) var phase: Phase

    public var losses: WorktreeLosses? {
        if case .asking(let losses) = phase { losses } else { nil }
    }

    public var isWorking: Bool { losses == nil }

    var reqId: String? {
        switch phase {
        case .checking(let reqId), .removing(let reqId): reqId
        case .asking: nil
        }
    }
}

extension CometStore {
    // Asks the core what the worktree of a tab would take with it. The answer opens the question.
    public func checkWorktree(tabId: String) {
        let reqId = UUID().uuidString.lowercased()
        guard !isDemoChange, ask({ try OutboundMessage.worktreeCheck(tabId: tabId, reqId: reqId) }) else { return }
        worktreeRemoval = WorktreeRemoval(tabId: tabId, phase: .checking(reqId: reqId))
    }

    public func removeWorktree() {
        guard let removal = worktreeRemoval, removal.losses != nil else { return }
        let reqId = UUID().uuidString.lowercased()
        let sent = ask { try OutboundMessage.worktreeRemove(tabId: removal.tabId, reqId: reqId) }
        worktreeRemoval = sent ? WorktreeRemoval(tabId: removal.tabId, phase: .removing(reqId: reqId)) : nil
    }

    // For the sheet that asks, as it closes. A removal the core has goes on.
    public func dropWorktreeQuestion() {
        if case .removing = worktreeRemoval?.phase { return }
        worktreeRemoval = nil
    }

    func takeWorktreeLosses(_ losses: WorktreeLosses, tabId: String, reqId: String?) {
        guard case .checking(let asked) = worktreeRemoval?.phase, asked == reqId else { return }
        worktreeRemoval = WorktreeRemoval(tabId: tabId, phase: .asking(losses))
    }

    func worktreeRemoved(tabId: String) {
        worktreeRemoval = nil
        closeTab(tabId)
    }

    func endWorktreeRemoval(reqId: String) {
        if worktreeRemoval?.reqId == reqId { worktreeRemoval = nil }
    }
}

extension OutboundMessage {
    static func worktreeCheck(tabId: String, reqId: String) throws -> String {
        try encodeJSON(["type": "worktree.check", "tabId": tabId, "reqId": reqId])
    }

    static func worktreeRemove(tabId: String, reqId: String) throws -> String {
        try encodeJSON(["type": "worktree.remove", "tabId": tabId, "reqId": reqId])
    }
}
