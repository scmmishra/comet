import Foundation
import Testing
@testable import CometKit

@MainActor
struct CometStorePastThreadsTests {
    private let desk = "/Users/me/code/desk"
    private let api = "/Users/me/code/api"
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
    private let paged: Set<String> = [CometProtocol.threadLoad, CometProtocol.threadPages]

    private func decode(_ json: String) throws -> IncomingMessage {
        try JSONDecoder().decode(IncomingMessage.self, from: Data(json.utf8))
    }

    private func store(features: Set<String>? = nil) throws -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: features ?? paged))
        store.handleIncoming(.tabs(tabs: [
            TabInfo(id: "t1", title: "Fix the login form", project: desk, agent: .claude),
            TabInfo(id: "t2", title: "Add tests", project: api, agent: .codex),
        ], active: "t1"))
        store.handleIncoming(try decode("""
        {"type": "agents", "agents": [
          {"id": "codex", "name": "Codex", "state": "ready", "features": [], "models": [
            {"value": "gpt-5-codex", "label": "GPT-5 Codex", "description": "Coding", "efforts": ["low", "medium"], "fast": false, "permissionModes": ["default", "acceptEdits"]}
          ]}
        ]}
        """))
        store.handleIncoming(.settings(CometSettings(threads: ThreadDefaults(agent: .claude, followUp: .steer), agents: [
            "codex": AgentDefaults(model: "gpt-5-codex", effort: "medium", permissionMode: .auto),
        ])))
        store.sentForTesting = []
        return store
    }

    private func sent(_ store: CometStore) throws -> [[String: Any]] {
        try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
    }

    private func thread(_ id: String, _ title: String, agent: AgentId = .codex, project: String? = nil, branch: String? = nil, at: Double = 1_000) -> ThreadSummary {
        ThreadSummary(id: id, agent: agent, title: title, branch: branch, updatedAt: at, project: project ?? desk)
    }

    private func answer(_ store: CometStore, _ project: String, _ threads: [ThreadSummary]) {
        store.handleIncoming(.projectThreads(project: project, threads: threads))
    }

    @Test func `the core's list decodes, and a thread of an agent the app does not know is dropped`() throws {
        let message = try decode("""
        {"type": "project", "project": "/d", "part": "threads", "value": [
          {"id": "s1", "agent": "codex", "title": "Fix it", "branch": "main", "pr": {"number": 4, "title": "Fix", "url": "https://x/4"}, "updatedAt": 1700000000000, "project": "/d-wt", "forkedFrom": "s0"},
          {"id": "s2", "agent": "someone", "title": "New", "updatedAt": 0, "project": "/d"}
        ]}
        """)
        guard case .projectThreads(let project, let threads) = message else { Issue.record("not a threads list"); return }
        #expect(project == "/d")
        #expect(threads == [ThreadSummary(id: "s1", agent: .codex, title: "Fix it", branch: "main", pr: ThreadPullRequest(number: 4, title: "Fix", url: "https://x/4"), updatedAt: 1_700_000_000_000, project: "/d-wt", forkedFrom: "s0")])
        #expect(threads.first?.projectName == "d-wt")

        guard case .threadSession(let tabId, let sessionId, let agent) = try decode(#"{"type": "thread.session", "tabId": "t1", "sessionId": "s1", "agent": "claude"}"#) else { Issue.record("not a session"); return }
        #expect([tabId, sessionId] == ["t1", "s1"])
        #expect(agent == .claude)
        guard case .threadSession(_, nil, nil) = try decode(#"{"type": "thread.session", "tabId": "t1"}"#) else { Issue.record("a tab with no thread"); return }
    }

    @Test func `a list loads, refreshes with the old list on screen, and tells failed, loading and empty apart`() throws {
        let store = try store()
        #expect(store.pastThreads(project: desk).phase == .notAsked)
        store.loadPastThreads(project: desk)
        let asked = try sent(store)
        #expect(asked.count == 1)
        #expect(asked.first?["type"] as? String == "project.get")
        #expect(asked.first?["part"] as? String == "threads")
        #expect(store.pastThreads(project: desk) == PastThreads(phase: .loading, threads: []))

        answer(store, desk, [])
        #expect(store.pastThreads(project: desk) == PastThreads(phase: .loaded, threads: []), "loaded and empty")

        answer(store, desk, [thread("s1", "Fix it")])
        store.sentForTesting = []
        store.loadPastThreads(project: desk)
        #expect(store.pastThreads(project: desk) == PastThreads(phase: .loading, threads: [thread("s1", "Fix it")]), "the old list stays while it loads")

        let reqId = try #require(try sent(store).first?["reqId"] as? String)
        store.handleIncoming(.error(message: "The folder does not exist.", detail: nil, reqId: reqId))
        #expect(store.pastThreads(project: desk).phase == .failed("The folder does not exist."))
        #expect(store.notice == nil, "the list shows its own error")

        store.sentForTesting = []
        store.loadPastThreads(project: desk)
        #expect(store.pastThreads(project: desk).phase == .loading, "Retry asks again")
        #expect(try sent(store).count == 1)
    }

    @Test func `a list the old connection did not answer is asked for again on the new one`() throws {
        let store = try store()
        store.loadPastThreads(project: desk)
        answer(store, desk, [thread("s1", "Fix it")])
        store.loadPastThreads(project: api)
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: paged))
        #expect(try sent(store).compactMap { $0["project"] as? String } == [api])
        #expect(store.pastThreads(project: api).phase == .loading)
        #expect(store.pastThreads(project: desk) == PastThreads(phase: .loaded, threads: [thread("s1", "Fix it")]))
    }

    @Test func `a thread open in a tab leaves the list, and comes back when its tab closes`() throws {
        let store = try store()
        answer(store, desk, [thread("s1", "Fix it"), thread("s2", "Add a page", agent: .claude)])
        store.handleIncoming(.threadSession(tabId: "t1", sessionId: "s2", agent: nil))
        store.handleIncoming(.threadSession(tabId: "t2", sessionId: "s1", agent: .claude))
        #expect(store.pastThreads(project: desk).threads.map(\.id) == ["s1"], "t1 runs Claude's s2. t2 runs Claude's s1, not Codex's")
        #expect(store.tab(running: thread("s2", "Add a page", agent: .claude))?.id == "t1")

        store.closeTab("t1")
        #expect(store.pastThreads(project: desk).threads.map(\.id) == ["s1", "s2"])
        store.handleIncoming(.threadSession(tabId: "t2", sessionId: nil, agent: nil))
        #expect(store.tab(running: thread("s1", "Fix it", agent: .claude)) == nil)
    }

    @Test func `the search looks through the open threads' projects, newest first, once each, and says while one loads`() throws {
        let store = try store()
        store.loadPastThreadsForSearch()
        #expect(try sent(store).compactMap { $0["project"] as? String } == [desk, api])
        answer(store, desk, [thread("s1", "Fix the scroll", at: 1_000), thread("s2", "Page threads", at: 3_000), thread("s9", "Fix the login", agent: .claude, project: "\(desk)-wt", at: 2_500)])
        var found = store.searchPastThreads(" fix ")
        #expect(found.threads.map(\.id) == ["s9", "s1"])
        #expect(found.loading, "api still loads")

        answer(store, api, [thread("s1", "Fix the scroll", at: 1_000), thread("s3", "Rename", project: api, branch: "fix/names", at: 2_000)])
        found = store.searchPastThreads("fix")
        #expect(found.threads.map(\.id) == ["s9", "s3", "s1"], "matched by branch too, as the open threads are, and s1 shows once")
        #expect(!found.loading)
        #expect(store.searchPastThreads("API").threads.map(\.id) == ["s3"], "matched by project name")
        #expect(store.searchPastThreads("nothing").threads.isEmpty)
        #expect(store.searchPastThreads("  ").threads.isEmpty, "an empty query matches nothing")

        store.loadPastThreads(project: api)
        let reqId = try #require(try sent(store).last?["reqId"] as? String)
        store.handleIncoming(.error(message: "No such folder", detail: nil, reqId: reqId))
        found = store.searchPastThreads("fix")
        #expect(found.failed && !found.loading)
        #expect(found.threads.map(\.id) == ["s9", "s3", "s1"], "a failed refresh keeps the last list")
    }

    @Test func `the search looks through a recent project with no open thread too, once each`() throws {
        let store = try store()
        let notes = "/Users/me/code/notes"
        store.handleIncoming(.recent(projects: [desk, notes]))
        store.loadPastThreadsForSearch()
        #expect(try sent(store).compactMap { $0["project"] as? String } == [desk, api, notes])
        answer(store, desk, [])
        answer(store, api, [])
        #expect(store.searchPastThreads("fix").loading, "notes still loads")
        answer(store, notes, [thread("s4", "Fix the outline", project: notes)])
        #expect(store.searchPastThreads("fix").threads.map(\.id) == ["s4"])
    }

    @Test func `a project's list groups by day, then by month, with the year when it is not this year`() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.locale = Locale(identifier: "en_US")
        calendar.timeZone = try #require(TimeZone(identifier: "UTC"))
        let now = try #require(calendar.date(from: DateComponents(year: 2026, month: 12, day: 15, hour: 9)))
        func at(_ year: Int, _ month: Int, _ day: Int, _ hour: Int = 12) throws -> Double {
            try #require(calendar.date(from: DateComponents(year: year, month: month, day: day, hour: hour))).timeIntervalSince1970 * 1000
        }
        let threads = [
            thread("old", "Old", at: try at(2025, 11, 3)),
            thread("today", "Today", at: try at(2026, 12, 15, 1)),
            thread("week", "Week", at: try at(2026, 12, 9)),
            thread("yesterday", "Yesterday", at: try at(2026, 12, 14, 23)),
            thread("nov", "November", at: try at(2026, 11, 19)),
            thread("eight", "Eight days", at: try at(2026, 12, 7)),
            thread("undated", "Undated", at: 0),
        ]
        let sections = PastThreadSection.sections(threads, now: now, calendar: calendar)
        #expect(sections.map(\.title) == ["Today", "Yesterday", "Last 7 days", "December", "November", "November 2025", "Earlier"])
        #expect(sections.map { $0.threads.map(\.id) } == [["today"], ["yesterday"], ["week"], ["eight"], ["nov"], ["old"], ["undated"]])
    }

    @Test func `opening a past thread makes a tab on its agent's defaults, keeps the Mac's front tab, resumes it and loads its first page`() throws {
        let store = try store()
        let past = thread("s1", "Fix the scroll", project: "\(desk)-wt")
        let tabId = try #require(store.openPastThread(past))
        let tab = try #require(store.tabs.first { $0.id == tabId })
        #expect(tab.title == "Fix the scroll")
        #expect(tab.project == "\(desk)-wt")
        #expect(ModelChoice(agent: tab.agent, model: tab.model, effort: tab.effort, permissionMode: tab.permissionMode) == ModelChoice(agent: .codex, model: "gpt-5-codex", effort: "medium", permissionMode: .default))
        #expect(store.session(for: tabId).history == .notLoaded, "the thread shows its loading state")

        let messages = try sent(store)
        #expect(messages.map { $0["type"] as? String } == ["tabs.save", "thread.resume", "thread.load"])
        #expect(messages[0]["active"] as? String == "t1")
        #expect(messages[1]["agent"] as? String == "codex")
        #expect(messages[1]["threadId"] as? String == "s1")
        #expect(messages[2]["turns"] as? Int == CometStore.firstPageTurns)

        store.sentForTesting = []
        #expect(store.openPastThread(past) == tabId, "a second tap opens the same tab")
        store.openTab(tabId)
        #expect(try sent(store).allSatisfy { $0["type"] as? String != "thread.load" && $0["type"] as? String != "thread.resume" }, "the resume already asked for it")
        answer(store, desk, [past])
        #expect(store.pastThreads(project: desk).threads.isEmpty)

        store.handleIncoming(.sessionHistory(tabId: tabId, items: [.user(id: "u1", text: "Fix it", images: [], at: nil, steered: nil, waiting: nil)], context: nil, rows: nil, older: nil))
        store.sentForTesting = []
        store.retryHistory(tabId: tabId)
        #expect(try sent(store).allSatisfy { $0["type"] as? String != "thread.resume" }, "a loaded thread does not resume again")
    }

    @Test func `a resume that fails shows the thread's error, and Retry resumes it again`() throws {
        let store = try store()
        let tabId = try #require(store.openPastThread(thread("s1", "Fix the scroll")))
        let reqId = try #require(try sent(store).first { $0["type"] as? String == "thread.resume" }?["reqId"] as? String)
        store.handleIncoming(.error(message: "Comet could not read the thread in “Fix the scroll”", detail: nil, reqId: reqId))
        #expect(store.session(for: tabId).historyError == "Comet could not read the thread in “Fix the scroll”")
        #expect(store.session(for: tabId).history == .notLoaded)
        #expect(store.notice == nil)

        store.sentForTesting = []
        store.retryHistory(tabId: tabId)
        let again = try sent(store)
        #expect(again.map { $0["type"] as? String } == ["thread.resume", "thread.load"])
        #expect(again[0]["reqId"] as? String != reqId)
        #expect(store.session(for: tabId).historyError == nil)
    }

    @Test func `a resume the connection lost goes again on the new connection, and its thread stays off the list`() throws {
        let store = try store()
        let past = thread("s1", "Fix the scroll")
        let tabId = try #require(store.openPastThread(past))
        store.openTab(tabId)
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: paged))
        answer(store, desk, [past])
        #expect(store.pastThreads(project: desk).threads.isEmpty)
        store.sentForTesting = []
        store.handleIncoming(.tabs(tabs: store.tabs, active: "t1"))
        #expect(try sent(store).compactMap { $0["type"] as? String }.filter { $0.hasPrefix("thread.") } == ["thread.resume", "thread.load"])
    }

    @Test func `a resume the core bound only loads on the new connection, so it ends no turn`() throws {
        let store = try store()
        let tabId = try #require(store.openPastThread(thread("s1", "Fix the scroll")))
        store.openTab(tabId)
        store.handleIncoming(.threadSession(tabId: tabId, sessionId: "s1", agent: .codex))
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: paged))
        store.sentForTesting = []
        store.handleIncoming(.tabs(tabs: store.tabs, active: "t1"))
        #expect(try sent(store).compactMap { $0["type"] as? String }.filter { $0.hasPrefix("thread.") } == ["thread.load"])
    }

    @Test func `a core without thread.load gets only the resume, which sends the thread whole`() throws {
        let store = try store(features: [])
        _ = try #require(store.openPastThread(thread("s1", "Fix the scroll")))
        #expect(try sent(store).map { $0["type"] as? String } == ["tabs.save", "thread.resume"])
    }

    @Test func `demo mode lists past threads, and opening one shows a small thread`() throws {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.enableDemoMode()
        let deskPath = try #require(store.recentProjects.first)
        store.loadPastThreads(project: deskPath)
        let list = store.pastThreads(project: deskPath)
        #expect(list.phase == .loaded)
        #expect(list.threads.count == 7)
        store.loadPastThreadsForSearch()
        #expect(store.searchPastThreads("feedback").threads.map(\.title) == ["Reply to the iOS beta feedback"])

        let first = try #require(list.threads.first)
        let tabId = try #require(store.openPastThread(first))
        #expect(store.session(for: tabId).history == .loaded)
        #expect(!store.session(for: tabId).items.isEmpty)
        #expect(store.pastThreads(project: deskPath).threads.count == 6)
    }

    @Test(arguments: [(DemoPastThreads.empty, PastThreads.Phase.loaded), (.loading, .loading)])
    func `demo mode stages each state of the list`(answer: DemoPastThreads, phase: PastThreads.Phase) throws {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.enableDemoMode(pastThreads: answer)
        let deskPath = try #require(store.recentProjects.first)
        store.loadPastThreads(project: deskPath)
        #expect(store.pastThreads(project: deskPath) == PastThreads(phase: phase))
    }

    @Test func `demo mode stages a failed list`() throws {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.enableDemoMode(pastThreads: .failed)
        let deskPath = try #require(store.recentProjects.first)
        store.loadPastThreads(project: deskPath)
        guard case .failed = store.pastThreads(project: deskPath).phase else { Issue.record("the list did not fail"); return }
    }

    @Test func `one project's search looks at titles and branches, newest first, and not at the project's name`() throws {
        let store = try store()
        store.loadPastThreads(project: desk)
        answer(store, desk, [thread("s1", "Fix the scroll", at: 1_000), thread("s2", "Page threads", branch: "fix/pages", at: 3_000), thread("s3", "Rename", at: 2_000)])
        #expect(store.searchPastThreads("fix", project: desk).map(\.id) == ["s2", "s1"])
        #expect(store.searchPastThreads("desk", project: desk).isEmpty)
        #expect(store.searchPastThreads(" ", project: desk).isEmpty)
        #expect(store.searchPastThreads("fix", project: api).isEmpty)
    }

    @Test func `the search says when a project's list was never asked for, so no match is not yet known`() throws {
        let store = try store()
        #expect(store.searchPastThreads("fix").notAsked)
        store.loadPastThreadsForSearch()
        answer(store, desk, [])
        answer(store, api, [])
        let found = store.searchPastThreads("fix")
        #expect(!found.notAsked && !found.loading && !found.failed)
    }

    @Test func `opening a past thread with no connection opens nothing and says the Mac cannot be reached`() throws {
        let store = try store()
        store.handleConnectionEvent(.disconnected(reason: "Offline", revoked: false))
        #expect(store.openPastThread(thread("s1", "Fix the scroll")) == nil)
        #expect(store.notice?.kind == .error)
        #expect(store.notice?.message == CometStore.unreachable)
        #expect(store.tabs.count == 2)
    }

    @Test func `a past row shows its age under a week, then the day and month, with the year when it is not this year`() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.locale = Locale(identifier: "en_GB")
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let now = Date(timeIntervalSince1970: 1_765_800_000) // 15 Dec 2025
        func label(daysAgo: Double) -> String? {
            ThreadAge.past(thread("s", "T", at: (now.timeIntervalSince1970 - daysAgo * 86_400) * 1000), now: now, calendar: calendar)
        }
        #expect(label(daysAgo: 1) == "1d")
        #expect(label(daysAgo: 6.9) == "6d")
        #expect(label(daysAgo: 26) == "19 Nov")
        #expect(label(daysAgo: 400) == "10 Nov 2024")
        #expect(ThreadAge.past(thread("s", "T", at: 0), now: now, calendar: calendar) == nil, "undated")
        #expect(ThreadAge.short(from: now.addingTimeInterval(-90), to: now) == "1m")
        #expect(ThreadAge.short(from: now.addingTimeInterval(-8 * 86_400), to: now) == "1w")
    }

    @Test func `with no connection a list is not asked for, in demo mode too, and only a lost connection reads as stale`() throws {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.enableDemoMode()
        let deskPath = try #require(store.recentProjects.first)
        let mac = try #require(store.connectionState.pairedMac)
        store.connectionState = .disconnected(mac, reason: "Offline")
        store.loadPastThreads(project: deskPath)
        #expect(store.pastThreads(project: deskPath).phase == .notAsked)
        #expect(store.connectionState.isStale)
        #expect(ConnectionState.reconnecting(mac, reason: "Lost").isStale)
        #expect(!ConnectionState.connectingToMac(mac).isStale)
        #expect(!ConnectionState.connected(mac).isStale)
    }

    @Test func `thread search matches pull request number, title, and link`() throws {
        let store = try store()
        let pr = ThreadPullRequest(number: 42, title: "Fix Safari scroll", url: "https://github.com/org/repo/pull/42")
        let withPR = ThreadSummary(id: "s-pr", agent: .codex, title: "Cleanup", branch: "chore", pr: pr, updatedAt: 2_000, project: desk)
        store.loadPastThreads(project: desk)
        store.loadPastThreads(project: api)
        answer(store, desk, [withPR])
        answer(store, api, [])

        for query in ["42", "#42", "#42 Fix", "Safari", "https://github.com/org/repo/pull/42", "github.com/org/repo/pull/42/files"] {
            #expect(store.searchPastThreads(query).threads.map(\.id) == ["s-pr"], "\(query)")
            #expect(store.searchPastThreads(query, project: desk).map(\.id) == ["s-pr"], "\(query)")
        }
        for query in ["github", "https", "com", "pull", "pull/42", "github.com/org/repo/pull/421"] {
            #expect(store.searchPastThreads(query).threads.isEmpty, "\(query)")
            #expect(store.searchPastThreads(query, project: desk).isEmpty, "\(query)")
        }
        for query in ["desk Safari", "Safari 42", "desk https://github.com/org/repo/pull/42"] {
            #expect(store.searchPastThreads(query).threads.map(\.id) == ["s-pr"], "each word matches a field: \(query)")
        }
        #expect(store.searchPastThreads("desk nope").threads.isEmpty, "every word must match")
    }
}
