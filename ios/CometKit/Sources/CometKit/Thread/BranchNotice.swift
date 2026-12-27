import Foundation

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
    // What to ask before the switch, as it takes uncommitted changes along.
    public let question: String?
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
    // The projects whose Space the phone reads before it switches, with the tab that asked.
    var checking: [String: (tabId: String, reqId: String)] = [:]
    // What the user has to confirm, by tab.
    var asking: [String: BranchChange] = [:]

    // Once shown, it stays for the same change, so it does not go as the user sends or clears the message.
    func shows(_ change: BranchChange, tabId: String, typed: Bool) -> Bool {
        !dismissed.contains(Dismissed(tabId: tabId, change: change)) && (typed || shown[tabId] == change)
    }

    mutating func keep(_ change: BranchChange, tabId: String) { shown[tabId] = change }
    mutating func endCheck(reqId: String) { checking = checking.filter { $0.value.reqId != reqId } }
    mutating func dismiss(_ change: BranchChange, tabId: String) { dismissed.insert(Dismissed(tabId: tabId, change: change)) }
}

extension CometStore {
    public func branchNotice(for tab: TabInfo) -> BranchNotice? {
        guard let change = branchChange(of: tab), branchNotices.shows(change, tabId: tab.id, typed: canSendDraft(tabId: tab.id)) else { return nil }
        let session = session(for: tab.id)
        return BranchNotice(
            change: change, restoring: branchNotices.restoring.contains(tab.project) || branchNotices.checking[tab.project] != nil,
            question: branchNotices.asking[tab.id] == change ? Self.question(spaces[tab.project]?.changes) : nil,
            working: session.canStop ? (session.busy ? agentName(tab.agent) : "the subagents") : nil
        )
    }

    // The view says so once it shows the notice.
    public func keepBranchNotice(tabId: String, _ change: BranchChange) { branchNotices.keep(change, tabId: tabId) }

    public func dismissBranchNotice(tabId: String, _ change: BranchChange) { branchNotices.dismiss(change, tabId: tabId) }

    // Asks first if the folder has uncommitted changes. The Space the phone holds may be older than those, so one that has
    // none is read again, and its answer decides.
    public func restoreBranch(tabId: String, confirmed: Bool = false) {
        guard let tab = tabs.first(where: { $0.id == tabId }), let change = branchChange(of: tab), let space = spaces[tab.project] else { return }
        if confirmed || (demoMode && space.isClean) { return switchBranch(of: tab, to: change) }
        guard space.isClean else { return branchNotices.asking[tabId] = change }
        let reqId = UUID().uuidString.lowercased()
        if ask({ try OutboundMessage.projectGet(project: tab.project, part: "space", reqId: reqId) }) {
            branchNotices.checking[tab.project] = (tabId, reqId)
        }
    }

    public func dropBranchQuestion(tabId: String) { branchNotices.asking[tabId] = nil }

    func answerBranchCheck(_ project: String) {
        guard let (tabId, _) = branchNotices.checking.removeValue(forKey: project),
              let tab = tabs.first(where: { $0.id == tabId }), let change = branchChange(of: tab)
        else { return }
        if spaces[project]?.isClean == true { switchBranch(of: tab, to: change) } else { branchNotices.asking[tabId] = change }
    }

    private func switchBranch(of tab: TabInfo, to change: BranchChange) {
        if demoMode, let space = spaces[tab.project] {
            let switched = Space(name: space.name, root: space.root, branch: change.thread, upstream: nil, changes: space.changes, pr: nil, worktree: space.worktree)
            handleIncoming(.projectSpace(project: tab.project, space: switched))
        } else if ask({ try OutboundMessage.branchRestore(tabId: tab.id) }) {
            branchNotices.restoring.insert(tab.project)
        }
    }

    private static func question(_ changes: SpaceChanges?) -> String {
        changes == nil
            ? "Comet could not check for uncommitted changes. Any you have will carry over to the other branch, or block the switch if they conflict."
            : "You have uncommitted changes. They'll carry over to the other branch, or block the switch if they conflict."
    }

    private func branchChange(of tab: TabInfo) -> BranchChange? {
        BranchChange(thread: tabBranches[tab.id], current: spaces[tab.project]?.branch)
    }
}

private extension Space {
    // No count means Git could not count, not that nothing changed.
    var isClean: Bool { changes?.files == 0 }
}
