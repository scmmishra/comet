// A thread whose folder is on another branch than the one it last ran on, by the Mac's rules in `branch_notice.rs`.
public struct BranchChange: Hashable, Sendable {
    public let thread: String
    public let current: String

    init?(thread: String?, current: String?) {
        guard let thread, let current, thread != current else { return nil }
        self.thread = thread
        self.current = current
    }
}

public struct BranchNotice: Equatable, Sendable {
    public let change: BranchChange
    public let restoring: Bool
    // What works in the thread now. The core switches no branch under it.
    let working: String?

    public var canRestore: Bool { !restoring && working == nil }
    public var detail: String {
        working.map { "Stop \($0) to restore the branch." } ?? "Sending will continue on \(change.current)."
    }
}

struct BranchNotices {
    private struct Dismissed: Hashable {
        let tabId: String
        let change: BranchChange
    }

    private var dismissed: Set<Dismissed> = []
    private var shown: [String: BranchChange] = [:]
    // The projects whose branch the core switches now. It sends the Space again at the end, also when Git refused.
    var restoring: Set<String> = []

    // Once shown, it stays for the same change, so it does not go as the user sends or clears the message.
    func shows(_ change: BranchChange, tabId: String, typed: Bool) -> Bool {
        !dismissed.contains(Dismissed(tabId: tabId, change: change)) && (typed || shown[tabId] == change)
    }

    mutating func keep(_ change: BranchChange, tabId: String) { shown[tabId] = change }
    mutating func dismiss(_ change: BranchChange, tabId: String) { dismissed.insert(Dismissed(tabId: tabId, change: change)) }
}

extension CometStore {
    public func branchNotice(for tab: TabInfo) -> BranchNotice? {
        guard let change = branchChange(of: tab), branchNotices.shows(change, tabId: tab.id, typed: canSendDraft(tabId: tab.id)) else { return nil }
        let session = session(for: tab.id)
        return BranchNotice(
            change: change, restoring: branchNotices.restoring.contains(tab.project),
            working: session.canStop ? (session.busy ? agentName(tab.agent) : "the subagents") : nil
        )
    }

    // The view says so once it shows the notice.
    public func keepBranchNotice(tabId: String, _ change: BranchChange) { branchNotices.keep(change, tabId: tabId) }

    public func dismissBranchNotice(tabId: String, _ change: BranchChange) { branchNotices.dismiss(change, tabId: tabId) }

    // Returns what to ask first, as the switch takes uncommitted changes along, and then sends nothing.
    @discardableResult
    public func restoreBranch(tabId: String, confirmed: Bool = false) -> String? {
        guard let tab = tabs.first(where: { $0.id == tabId }), let change = branchChange(of: tab), let space = spaces[tab.project] else { return nil }
        // No count means Git could not count, not that nothing changed.
        if !confirmed, space.changes?.files != 0 {
            return space.changes == nil
                ? "Comet could not check for uncommitted changes. Any you have will carry over to the other branch, or block the switch if they conflict."
                : "You have uncommitted changes. They'll carry over to the other branch, or block the switch if they conflict."
        }
        if demoMode {
            let switched = Space(name: space.name, root: space.root, branch: change.thread, upstream: nil, changes: space.changes, pr: nil, worktree: space.worktree)
            handleIncoming(.projectSpace(project: tab.project, space: switched))
        } else if ask({ try OutboundMessage.branchRestore(tabId: tabId) }) {
            branchNotices.restoring.insert(tab.project)
        }
        return nil
    }

    private func branchChange(of tab: TabInfo) -> BranchChange? {
        BranchChange(thread: tabBranches[tab.id], current: spaces[tab.project]?.branch)
    }
}
