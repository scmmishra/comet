import Foundation
import Testing
@testable import CometKit

@MainActor
struct CometStoreReconnectTests {
    private let desk = "/repo/desk"
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
    private let tabs = [
        TabInfo(id: "front", title: "Front", project: "/repo/desk", agent: .claude),
        TabInfo(id: "t1", title: "One", project: "/repo/desk", agent: .claude),
        TabInfo(id: "t2", title: "Two", project: "/repo/desk", agent: .claude),
    ]

    private func connect(_ store: CometStore, threadLoad: Bool = true) {
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: threadLoad ? [CometProtocol.threadLoad] : []))
        store.handleIncoming(.tabs(tabs: tabs, active: "front"))
    }

    private func store(threadLoad: Bool = true) -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        connect(store, threadLoad: threadLoad)
        store.sentForTesting = []
        return store
    }

    private func sent(_ store: CometStore) throws -> [[String: Any]] {
        try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
    }

    private func types(_ store: CometStore) throws -> [String] {
        try sent(store).compactMap { $0["type"] as? String }
    }

    private func history(_ tabId: String, _ text: String) -> IncomingMessage {
        .sessionHistory(tabId: tabId, items: [.text(id: "a-\(text)", text: text, done: true, at: nil, interrupted: nil)], context: nil, rows: nil)
    }

    private func reconnect(_ store: CometStore, threadLoad: Bool = true) {
        store.handleConnectionEvent(.reconnecting(reason: "The network connection was lost."))
        connect(store, threadLoad: threadLoad)
    }

    @Test func `a thread asks the core for itself alone, and asks again after a reconnect`() throws {
        let store = store()
        store.openTab("t1")
        #expect(try sent(store).filter { $0["type"] as? String != "project.get" }.map { $0["type"] as? String } == ["thread.load"])
        #expect(try sent(store).first { $0["type"] as? String == "thread.load" }?["tabId"] as? String == "t1")
        store.handleIncoming(history("t1", "before"))
        store.leaveTab()

        store.sentForTesting = []
        store.openTab("t1")
        #expect(try !types(store).contains("thread.load"), "a loaded thread is not asked for again")
        store.leaveTab()

        reconnect(store)
        #expect(store.session(for: "t1").history == .stale)
        store.sentForTesting = []
        store.openTab("t1")
        #expect(try types(store).filter { $0 != "project.get" } == ["thread.load"])
        #expect(store.coreActiveTabId == "front")
    }

    @Test func `the thread on screen keeps its items until the new history replaces them`() throws {
        let store = store()
        store.openTab("t1")
        store.handleIncoming(history("t1", "before"))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(.permission(id: "p", requestId: "r", tool: "Bash", kind: "command", detail: "ls", reason: nil, allowSession: false, answered: false))))
        store.sentForTesting = []

        store.handleConnectionEvent(.reconnecting(reason: "The network connection was lost."))
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.threadLoad]))
        #expect(try sent(store).isEmpty, "the phone waits for the new tabs before it asks")
        #expect(store.session(for: "t1").history == .stale)
        #expect(store.session(for: "t1").items.map(\.id) == ["a-before", "p"])

        store.handleIncoming(.tabs(tabs: tabs, active: "front"))
        #expect(try sent(store).filter { $0["type"] as? String == "thread.load" }.map { $0["tabId"] as? String } == ["t1"])
        #expect(store.session(for: "t1").items.map(\.id) == ["a-before", "p"])

        store.handleIncoming(history("t1", "after"))
        #expect(store.session(for: "t1").history == .loaded)
        #expect(store.session(for: "t1").items.map(\.id) == ["a-after"], "the request answered in the gap is gone")
        #expect(store.session(for: "t1").pendingPermission == nil)
    }

    // What a core sends for a busy thread before its history: it has laid out none of the thread's items yet.
    private func greetBusy(_ store: CometStore) {
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .status(busy: true)))
        store.handleIncoming(.sessionRows(tabId: "t1", rows: [.working(id: "working:start", since: nil)]))
    }

    @Test(arguments: [true, false])
    func `a busy thread keeps its messages through reconnects, until its history comes`(onScreen: Bool) {
        let store = store()
        let items: [ThreadItem] = [.text(id: "a1", text: "One", done: true, at: nil, interrupted: nil)]
        store.openTab("t1")
        store.handleIncoming(.sessionHistory(tabId: "t1", items: items, context: nil, rows: [.item(id: "a1")]))
        if !onScreen { store.leaveTab() }

        reconnect(store)
        greetBusy(store)
        store.handleIncoming(.sessionRowsPatch(tabId: "t1", from: 1, rows: [.item(id: "a2")]))
        #expect(store.sessions.lines("t1").map(\.id) == ["a1"])

        reconnect(store)
        #expect(!store.session(for: "t1").busy)
        #expect(store.sessions.lines("t1").map(\.id) == ["a1"])

        store.handleIncoming(.sessionHistory(tabId: "t1", items: items, context: nil, rows: [.item(id: "a1")]))
        store.handleIncoming(.sessionRowsPatch(tabId: "t1", from: 1, rows: [.working(id: "working:a1", since: 5)]))
        #expect(store.sessions.lines("t1").map(\.id) == ["a1", "working:a1"])
    }

    @Test func `a turn that ended while the phone was away no longer says it works`() {
        let store = store()
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .status(busy: true)))
        store.handleIncoming(.sessionHistory(
            tabId: "t1", items: [.text(id: "a1", text: "One", done: false, at: nil, interrupted: nil)], context: nil, rows: [.working(id: "working:u1", since: 5), .item(id: "a1")]
        ))
        #expect(store.sessions.lines("t1").map(\.id) == ["working:u1", "a1"])

        reconnect(store)
        #expect(store.sessions.lines("t1").map(\.id) == ["a1"])
        greetBusy(store)
        #expect(store.sessions.lines("t1").map(\.id) == ["working:u1", "a1"])
    }

    @Test func `a history that fails after a reconnect keeps the messages beside its error, and a retry clears the error`() {
        let store = store()
        store.openTab("t1")
        store.handleIncoming(history("t1", "before"))
        reconnect(store)
        store.handleConnectionEvent(.unreadable(UnreadableFrame(reason: .malformed, type: "session.history", tabId: "t1")))
        #expect(store.session(for: "t1").historyError == "Comet could not read this thread from your Mac.")
        #expect(store.sessions.lines("t1").map(\.id) == ["a-before"])

        store.retryHistory(tabId: "t1")
        reconnect(store)
        store.handleIncoming(history("t1", "after"))
        #expect(store.session(for: "t1").historyError == nil)
        #expect(store.sessions.lines("t1").map(\.id) == ["a-after"])
    }

    @Test func `a closed thread on screen is not asked for after a reconnect`() throws {
        let store = store()
        store.openTab("t1")
        store.handleIncoming(history("t1", "before"))
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.threadLoad]))
        store.sentForTesting = []
        store.handleIncoming(.tabs(tabs: tabs.filter { $0.id != "t1" }, active: "front"))
        #expect(try !types(store).contains("thread.load"))
    }

    @Test func `a reconnect clears what the core sends again only while it holds it`() throws {
        let store = store()
        store.openTab("t1")
        store.handleIncoming(history("t1", "one"))
        store.leaveTab()
        store.handleIncoming(history("t2", "two"))
        for id in ["t1", "t2"] {
            store.handleIncoming(.sessionEvent(tabId: id, event: .status(busy: true)))
            store.handleIncoming(.sessionEvent(tabId: id, event: .stopping(since: 0, unresponsive: false)))
            store.handleIncoming(.queue(tabId: id, messages: [QueuedMessage(id: "q-\(id)", text: "Next")], held: true))
            store.handleIncoming(.threadBranch(tabId: id, branch: "feature"))
        }
        store.handleIncoming(.sessionEvent(tabId: "t2", event: .item(.question(id: "q", requestId: "r", questions: [], answered: false))))

        reconnect(store)
        for id in ["t1", "t2"] {
            let s = store.session(for: id)
            #expect(!s.busy && !s.stopping)
            #expect(s.queued.isEmpty && !s.queueHeld)
            #expect(store.tabBranches[id] == nil)
            #expect(s.history == .stale)
        }
        #expect(store.session(for: "t2").items.map(\.id) == ["a-two"], "an open request of a background thread comes again only if it is still open")
        #expect(store.attention(for: "t2") != .needsYou)

        store.handleIncoming(.queue(tabId: "t2", messages: [QueuedMessage(id: "q-t2", text: "Next")], held: false))
        #expect(store.session(for: "t2").queued.map(\.id) == ["q-t2"])
        #expect(store.session(for: "t1").queued.isEmpty, "a queue that emptied in the gap stays empty")
    }

    @Test func `the remove button drops the row, even for a message the core no longer holds`() throws {
        let store = store()
        store.handleIncoming(.queue(tabId: "t1", messages: [QueuedMessage(id: "q1", text: "One"), QueuedMessage(id: "q2", text: "Two")], held: true))
        store.removeQueued(tabId: "t1", id: "q1")
        #expect(store.session(for: "t1").queued.map(\.id) == ["q2"])
        #expect(store.session(for: "t1").queueHeld)
        store.removeQueued(tabId: "t1", id: "q2")
        #expect(store.session(for: "t1").queued.isEmpty && !store.session(for: "t1").queueHeld)
        #expect(try types(store) == ["queue.remove", "queue.remove"])
    }

    @Test func `no tab save from the phone moves the Mac's front tab`() throws {
        let store = store()
        store.openTab("t1")
        store.handleIncoming(history("t1", "one"))
        store.setPermissionMode(tabId: "t1", .auto)
        store.closeTab("t2")
        let saves = try sent(store).filter { $0["type"] as? String == "tabs.save" }
        #expect(saves.count == 2)
        #expect(saves.allSatisfy { $0["active"] as? String == "front" })

        store.handleIncoming(.tabs(tabs: tabs, active: "t2"))
        store.sentForTesting = []
        store.setPermissionMode(tabId: "t1", .default)
        #expect(try sent(store).first?["active"] as? String == "t2", "the save sends the front tab the core last named")
    }

    @Test func `an older core loads a thread by bringing its tab to the front`() throws {
        let store = store(threadLoad: false)
        store.openTab("t1")
        let saves = try sent(store).filter { $0["type"] as? String == "tabs.save" }
        #expect(saves.map { $0["active"] as? String } == ["t1"])
        #expect(try !types(store).contains("thread.load"))
        #expect(store.coreActiveTabId == "t1")

        store.sentForTesting = []
        store.openTab("front")
        #expect(try sent(store).filter { $0["type"] as? String == "tabs.save" }.map { $0["active"] as? String } == ["front"])

        store.handleIncoming(history("front", "one"))
        reconnect(store, threadLoad: false)
        store.sentForTesting = []
        store.handleIncoming(.tabs(tabs: tabs, active: "front"))
        #expect(try !types(store).contains("tabs.save"), "the core sends its front tab to every new connection")
    }

    private func searches(_ store: CometStore) throws -> [String] {
        try sent(store).filter { $0["type"] as? String == "files.search" }.compactMap { $0["query"] as? String }
    }

    private func answerSearch(_ store: CometStore, _ query: String, _ paths: [String]) throws {
        let reqId = try #require(try sent(store).last { $0["type"] as? String == "files.search" }?["reqId"] as? String)
        store.handleIncoming(.filesFound(project: desk, query: query, paths: paths, reqId: reqId))
    }

    @Test func `a file search with no answer is asked again after a reconnect, and one with an answer is not`() throws {
        let store = store()
        store.searchFiles(project: desk, query: "ta")
        reconnect(store)
        #expect(try searches(store) == ["ta", "ta"], "the connection dropped before the Mac answered")
        let old = try #require(try sent(store).first { $0["type"] as? String == "files.search" }?["reqId"] as? String)
        store.handleIncoming(.error(message: "Cancelled", detail: nil, reqId: old))
        try answerSearch(store, "ta", ["src/tabs.rs"])
        #expect(store.fileResults(project: desk, query: "ta").paths == ["src/tabs.rs"])

        store.sentForTesting = []
        reconnect(store)
        #expect(try searches(store).isEmpty)

        store.handleConnectionEvent(.reconnecting(reason: "The network connection was lost."))
        store.searchFiles(project: desk, query: "tail")
        #expect(try searches(store).isEmpty)
        connect(store)
        #expect(try searches(store) == ["tail"], "typed with no connection")
        try answerSearch(store, "tail", [])
        reconnect(store)
        #expect(try searches(store) == ["tail"], "no match is an answer")
    }

    @Test func `the file finder searches apart from the message box`() throws {
        let store = store()
        store.searchFiles(project: desk, query: "ta")
        store.searchFiles(project: desk, query: "zed", for: .finder)
        #expect(try searches(store) == ["ta", "zed"])
        let ids = try sent(store).filter { $0["type"] as? String == "files.search" }.compactMap { $0["reqId"] as? String }
        #expect(Set(ids).count == 2)
        reconnect(store)
        #expect(try searches(store).sorted() == ["ta", "ta", "zed", "zed"], "each one the connection took is asked again")

        let zed = try #require(try sent(store).last { $0["query"] as? String == "zed" }?["reqId"] as? String)
        store.handleIncoming(.error(message: "No such folder", detail: nil, reqId: zed))
        #expect(store.fileResults(project: desk, query: "zed", for: .finder).state == .failed)
        #expect(store.notice == nil, "the list says it failed")
        let ta = try #require(try sent(store).last { $0["query"] as? String == "ta" }?["reqId"] as? String)
        store.handleIncoming(.filesFound(project: desk, query: "ta", paths: ["src/tabs.rs"], reqId: ta))
        #expect(store.fileResults(project: desk, query: "ta") == FileResults(paths: ["src/tabs.rs"], state: .done))
        #expect(store.fileResults(project: desk, query: "zed", for: .finder).state == .failed)
    }

    @Test func `a failed file search is not one with no match, and the same query typed again asks again`() throws {
        let store = store()
        store.searchFiles(project: desk, query: "ta")
        let reqId = try #require(try sent(store).last?["reqId"] as? String)
        store.handleIncoming(.error(message: "No such folder", detail: nil, reqId: reqId))
        #expect(store.fileResults(project: desk, query: "ta") == FileResults(paths: [], state: .failed))
        reconnect(store)
        #expect(try searches(store) == ["ta"], "an error is an answer")
        store.searchFiles(project: desk, query: "ta")
        #expect(try searches(store) == ["ta", "ta"])
        #expect(store.fileResults(project: desk, query: "ta").state == .searching)
        try answerSearch(store, "ta", [])
        #expect(store.fileResults(project: desk, query: "ta") == FileResults(paths: [], state: .done))
    }
}
