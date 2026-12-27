import Foundation

public enum NewWorktree: Sendable, Equatable {
    // The next message starts the thread in one.
    case chosen
    // A message asked for one, and the core makes it.
    case making
}

// The tabs whose thread is to start in a new worktree, by the Mac's rules in `worktrees.rs`. A draft that is no tab yet
// keeps the choice itself.
struct NewWorktrees: Equatable {
    private var tabs: [String: NewWorktree] = [:]

    init(chosen: Set<String> = []) {
        tabs = Dictionary(uniqueKeysWithValues: chosen.map { ($0, .chosen) })
    }

    subscript(tabId: String) -> NewWorktree? { tabs[tabId] }

    var chosen: Set<String> { Set(tabs.filter { $0.value == .chosen }.keys) }

    mutating func choose(_ tabId: String) { tabs[tabId] = .chosen }
    mutating func make(_ tabId: String) { tabs[tabId] = .making }
    mutating func settle(_ tabId: String) { tabs[tabId] = nil }

    // Whether the message that goes now asks for one. One that goes while a worktree is made does not ask for a second.
    mutating func take(_ tabId: String) -> Bool {
        guard tabs[tabId] == .chosen else { return false }
        make(tabId)
        return true
    }

    // The core waits no more. With `again`, the next message asks for one again.
    mutating func waitEnded(_ tabId: String, again: Bool) { tabs[tabId] = again ? .chosen : nil }

    mutating func moved(_ tabId: String) { if tabs[tabId] == .making { settle(tabId) } }

    // The end of a wait may have come while the phone was away.
    mutating func forgetMaking() { tabs = tabs.filter { $0.value == .chosen } }

    mutating func keep(_ tabIds: Set<String>) { tabs = tabs.filter { tabIds.contains($0.key) } }
}

extension CometStore {
    public func newWorktree(for tabId: String) -> NewWorktree? { newWorktrees[tabId] }

    // Starts the thread in the project's own folder after all.
    public func keepProjectFolder(tabId: String) {
        if newWorktrees[tabId] == .chosen { newWorktrees.settle(tabId) }
    }
}
