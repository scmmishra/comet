import Foundation

public enum Route: Hashable, Sendable {
    case thread(String)
    case review(tabId: String, scope: ReviewScope)
    case subagent(tabId: String, id: String)
}

// Where the app is, read by the phone layout and the wide layout alike, so a change of window width keeps it. A new
// thread and an open thread never show together: starting one closes the other.
public struct Navigation<Sheet: Hashable>: Equatable {
    // The open thread first, then what sits over it.
    public var path: [Route] = [] {
        didSet { if !path.isEmpty && composing { composing = false } }
    }
    public var composing = false {
        didSet { if composing && !path.isEmpty { path = [] } }
    }
    public var sheet: Sheet?
    // The search field at the foot of the thread list is open.
    public var searching = false

    public init() {}

    public var tabId: String? {
        guard case .thread(let id) = path.first else { return nil }
        return id
    }

    // Review and subagents, over the open thread.
    public var over: [Route] {
        get { Array(path.dropFirst()) }
        set { path = Array(path.prefix(1)) + newValue }
    }

    public mutating func open(_ tabId: String) {
        path = [.thread(tabId)]
    }

    // The draft opens in place of the open thread, in both layouts.
    @MainActor
    public mutating func startNewThread(in project: String? = nil, on store: CometStore) {
        store.startNewThread(in: project)
        composing = true
    }

    // Closing the open thread leaves nothing open, in both layouts.
    @MainActor
    public mutating func close(_ tabId: String, on store: CometStore) {
        store.closeTab(tabId)
        if self.tabId == tabId { path = [] }
    }

    // The list is where search shows, so the phone leaves the open thread or the new thread for it.
    public mutating func openSearch(listBesideThread: Bool) {
        if !listBesideThread {
            path = []
            composing = false
        }
        searching = true
    }

    public mutating func back() {
        if !path.isEmpty { path.removeLast() }
    }
}
