import Foundation
import Observation

// The matches one line of the thread marks, as the texts inside it see them.
public struct FindMarks: Sendable, Equatable {
    public var place: ThreadFind.Place = []
    // Which of the finder's `shows` put the current match on screen.
    public let shows: Int
    let query: String
    let current: ThreadFind.Match?

    public init() {
        self.init(query: "", current: nil, shows: 0)
    }

    init(query: String, current: ThreadFind.Match?, shows: Int) {
        self.query = query
        self.current = current
        self.shows = shows
    }

    public var isEmpty: Bool { query.isEmpty }

    // Whether the search is at a match in the text at `place`.
    public func isCurrent(at place: Int...) -> Bool { current?.place == self.place + place }

    // With whether each one is the match the search is at.
    public func ranges(in text: String) -> [(range: Range<String.Index>, current: Bool)] {
        ThreadFind.ranges(of: query, in: text).enumerated().map { nth, range in
            (range, current.map { $0.place == place && $0.nth == nth } ?? false)
        }
    }
}

// Find in Thread: one search at a time, in the thread whose bar is open.
@MainActor
@Observable
public final class ThreadFinder {
    public private(set) var tabId: String?
    public var query = "" {
        didSet { if query != oldValue { search() } }
    }
    // The words `matches` is the answer to.
    private var answered = ""
    public private(set) var matches: [ThreadFind.Match] = []
    // The items with a match in them.
    private var holders: Set<String> = []
    // The match the search is at, by its place in `matches`.
    public private(set) var at: Int?
    // Counts each time the thread has to scroll to the current match.
    public private(set) var shows = 0
    // `shows` while the search is at a match, so a bar that only opened moves nothing.
    public var shown: Int? { at == nil ? nil : shows }
    // Counts each time the bar has to take the keyboard.
    public private(set) var asks = 0

    @ObservationIgnored private let sessions: Sessions
    @ObservationIgnored private var find = ThreadFind()
    @ObservationIgnored private var job: Task<Void, Never>?
    // What this search opened, as it was before. New words put it back, since each letter is a search.
    @ObservationIgnored private var opened: [String: Bool?] = [:]

    nonisolated init(sessions: Sessions) {
        self.sessions = sessions
    }

    public var current: ThreadFind.Match? { at.map { matches[$0] } }
    public var searching: Bool { query != answered }

    public func open(_ tabId: String) {
        if self.tabId != tabId { close() }
        self.tabId = tabId
        asks += 1
    }

    // What the search opened stays open, so the thread stays where the user reads.
    public func close() {
        opened = [:]
        query = ""
        find = ThreadFind()
        tabId = nil
    }

    public func step(forward: Bool) {
        guard !matches.isEmpty else { return }
        at = at.map { ($0 + (forward ? 1 : -1) + matches.count) % matches.count } ?? matches.count - 1
        show()
    }

    public func marks(_ item: String) -> FindMarks {
        guard holders.contains(item) else { return FindMarks() }
        let current = current.flatMap { $0.item == item ? $0 : nil }
        return FindMarks(query: answered, current: current, shows: current == nil ? 0 : shows)
    }

    // New words search by themselves. A thread that changed searches again, and stays at its match. Reading a long
    // thread for the first time takes long, so it happens off the main actor. A search asked for meanwhile starts once
    // this one ends.
    public func search() {
        guard let tabId, !query.isEmpty, let session = sessions[tabId] else { return take([], for: query) }
        guard job == nil else { return }
        let (query, version) = (query, sessions.version(tabId))
        job = Task {
            let (matches, find) = await Self.matches(of: query, in: session, with: find)
            job = nil
            if self.tabId == tabId {
                self.find = find
                if self.query == query { take(matches, for: query) }
            }
            if self.tabId != tabId || self.query != query || sessions.version(tabId) != version { search() }
        }
    }

    @concurrent
    private nonisolated static func matches(of query: String, in session: TabSessionState, with find: ThreadFind) async -> ([ThreadFind.Match], ThreadFind) {
        var find = find
        let matches = find.matches(of: query, in: session)
        return (matches, find)
    }

    // New words start at the newest match, as on the Mac.
    private func take(_ matches: [ThreadFind.Match], for query: String) {
        let (starts, was) = (query != answered, current)
        self.matches = matches
        holders = Set(matches.lazy.map(\.item))
        answered = query
        guard starts else {
            at = was.flatMap { was in matches.firstIndex { $0.isAt(was) } ?? matches.indices.last }
            return
        }
        if let tabId, !opened.isEmpty { sessions.mutate(tabId) { for (id, was) in opened where $0.open[id] == true { $0.open[id] = was } } }
        opened = [:]
        at = matches.indices.last
        show()
    }

    private func show() {
        guard let tabId, let current else { return }
        let open = sessions[tabId]?.open ?? [:], hiding = current.opens.filter { open[$0] != true }
        if !hiding.isEmpty { sessions.mutate(tabId) { for id in hiding { $0.open[id] = true } } }
        for id in hiding { opened.updateValue(open[id], forKey: id) }
        shows += 1
    }

    // For tests: once every search asked for has its answer.
    func settle() async {
        while let job { await job.value }
    }
}
