import Foundation

public enum Route: Hashable, Sendable {
    case workspaceSidebar(String)
    case thread(String)
    case review(tabId: String, scope: ReviewScope, path: String? = nil)
    case subagent(tabId: String, id: String)
    case file(tabId: String, FileReference)
    case terminal(tabId: String, TerminalReference)

    public var tabId: String {
        switch self {
        case .workspaceSidebar(let id), .thread(let id), .review(let id, _, _), .subagent(let id, _), .file(let id, _), .terminal(let id, _): id
        }
    }
}

// Where the app is, read by the phone layout and the wide layout alike, so a change of window width keeps it. A new
// thread and an open thread never show together: starting one closes the other.
public struct Navigation<Sheet: Hashable>: Equatable {
    // The open tab's workspace sidebar, its thread, or both in that order, then what sits over them.
    public var path: [Route] = [] {
        didSet { if !path.isEmpty && composing { composing = false } }
    }
    public var composing = false {
        didSet { if composing && !path.isEmpty { path = [] } }
    }
    public var sheet: Sheet?
    // The search field at the foot of the thread list is open.
    public var searching = false
    // The project whose past threads show: in a sheet on the phone, and over the thread list in the wide layout's
    // sidebar.
    public var pastThreads: String?

    public init() {}

    public var tabId: String? {
        switch path.first {
        case .thread(let id), .workspaceSidebar(let id): id
        default: nil
        }
    }

    // Review, subagents and files, over the open workspace or thread.
    public var over: [Route] {
        get { Array(path.dropFirst(roots.count)) }
        set { path = roots + newValue }
    }

    // The thread on screen, with nothing over it.
    public func shownThread(in layout: WindowLayout) -> String? {
        switch path.last {
        case .thread(let id): id
        case .workspaceSidebar(let id): layout == .phone ? nil : id
        case .review, .subagent, .file, .terminal, nil: nil
        }
    }

    private var roots: [Route] {
        Array(path.prefix {
            switch $0 {
            case .workspaceSidebar, .thread: true
            case .review, .subagent, .file, .terminal: false
            }
        })
    }

    // The thread opens in place of the past threads, so its row shows in the list.
    public mutating func open(_ tabId: String) {
        path = [.thread(tabId)]
        pastThreads = nil
    }

    public mutating func openWorkspace(_ tabId: String) {
        path = [.workspaceSidebar(tabId)]
        pastThreads = nil
    }

    // A thread opened without its workspace sidebar stays as it is, with what sits over it.
    public mutating func openWorkspaceItem(_ tabId: String) {
        if path == [.workspaceSidebar(tabId)] {
            path.append(.thread(tabId))
        } else if path.first != .thread(tabId) {
            path = [.workspaceSidebar(tabId), .thread(tabId)]
        }
    }

    // The caller opens the tab it returns, as it opens a tab tapped in the list. With no connection the past threads
    // still go, so the store's notice shows.
    @MainActor
    public mutating func openPastThread(_ thread: ThreadSummary, on store: CometStore) -> String? {
        pastThreads = nil
        return store.openPastThread(thread)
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
        guard store.closeTab(tabId) else { return }
        if self.tabId == tabId { path = [] }
    }

    // A tab that is gone, as with its worktree, leaves the screen with all that sits over it. Another device may have
    // closed it, so a sheet that is not about the tab stays.
    @MainActor
    public mutating func leaveClosedTabs(on store: CometStore, sheetTab: (Sheet) -> String?) {
        func isGone(_ id: String?) -> Bool { id != nil && !store.tabs.contains { $0.id == id } }
        if isGone(tabId) { path = [] }
        if isGone(sheet.flatMap(sheetTab)) { sheet = nil }
    }

    // The list is where search shows, so the phone leaves the open thread or the new thread for it, and the past
    // threads over the list go.
    public mutating func openSearch(listBesideThread: Bool) {
        if !listBesideThread {
            path = []
            composing = false
        }
        pastThreads = nil
        searching = true
    }

    // The store keeps the scope a review shows, so the one asked for replaces the last one picked.
    @MainActor
    public mutating func show(_ target: OpenTarget, tabId: String, on store: CometStore) {
        switch target {
        case .file(let file):
            path.append(.file(tabId: tabId, file))
        case .terminal(let terminal):
            path.append(.terminal(tabId: tabId, terminal))
        case .review(let scope, let file):
            store.setReviewScope(scope, for: tabId)
            path.append(.review(tabId: tabId, scope: scope, path: file))
        }
    }

    // One that is the screen below, as the subagent that started this one may be, goes back.
    public mutating func openSubagent(_ id: String, tabId: String) {
        let route = Route.subagent(tabId: tabId, id: id)
        if path.dropLast().last == route { back() } else { path.append(route) }
    }

    public mutating func back() {
        if !path.isEmpty { path.removeLast() }
    }
}
