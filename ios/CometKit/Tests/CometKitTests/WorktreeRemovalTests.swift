import Foundation
import Testing
@testable import CometKit

@MainActor
struct WorktreeRemovalTests {
    private let side = "/Users/me/w/side"
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")

    private func store() -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        connect(store)
        store.handleIncoming(.projectSpace(project: side, space: Space(name: "side", root: side, branch: "side", upstream: nil, changes: nil, pr: nil, worktree: SpaceWorktree(main: "/Users/me/web"))))
        store.sentForTesting = []
        return store
    }

    private func connect(_ store: CometStore) {
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me"))
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "t", title: "Side", project: side, agent: .claude), TabInfo(id: "u", title: "Web", project: "/Users/me/web", agent: .claude)], active: "u"))
    }

    private func sent(_ store: CometStore) throws -> [[String: Any]] {
        try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
    }

    private func losses(_ json: String, tabId: String = "t", reqId: String? = nil) throws -> IncomingMessage {
        let reqId = reqId.map { ", \"reqId\": \"\($0)\"" } ?? ""
        return try JSONDecoder().decode(IncomingMessage.self, from: Data(#"{"type": "worktree.losses", "tabId": "\#(tabId)"\#(reqId), \#(json)}"#.utf8))
    }

    private func words(_ json: String) throws -> String {
        guard case .worktreeLosses(_, let losses, _) = try losses(json) else { Issue.record("Expected losses"); return "" }
        let all = losses.words(place: "~/w/side"), start = "Comet deletes ~/w/side and closes this tab."
        #expect(all.hasPrefix(start))
        return String(all.dropFirst(start.count))
    }

    @Test func `the question says what is lost and never takes unknown for nothing`() throws {
        #expect(try words(#""branch": "side", "uncommitted": 0, "ignored": false"#) == " The branch side stays.")
        #expect(try words(#""branch": "side", "uncommitted": 1, "ignored": false"#) == " The branch side stays. Uncommitted work in 1 file will be lost.")
        #expect(try words(#""branch": "side", "uncommitted": 1200, "ignored": true"#) == " The branch side stays. Uncommitted work in 1,200 files will be lost. Files that Git ignores, such as .env files, go too.")
        #expect(try words(#""branch": "side", "ignored": false"#) == " The branch side stays. Comet could not check what is uncommitted in it. All of it will be lost, files that Git ignores included.")
    }

    @Test func `the question names the repos that go too`() throws {
        func repos(_ names: [String]) throws -> String {
            let list = names.map { "\"\($0)\"" }.joined(separator: ", ")
            return String(try words(#""branch": "side", "uncommitted": 0, "ignored": false, "repos": [\#(list)]"#).dropFirst(" The branch side stays.".count))
        }
        #expect(try repos(["vendor/lib"]) == " The repo in vendor/lib goes too, with its commits.")
        #expect(try repos(["a", "b"]) == " 2 repos inside it go too, with their commits: a, b.")
        #expect(try repos(["a", "b", "c"]) == " 3 repos inside it go too, with their commits: a, b, c.")
        #expect(try repos(["a", "b", "c", "d", "e"]) == " 5 repos inside it go too, with their commits: a, b, c and 2 more.")
    }

    @Test func `on a detached head the question says which commits are lost and names no branch`() throws {
        #expect(try words(#""uncommitted": 0, "ignored": false, "commits": 0"#) == "")
        #expect(try words(#""uncommitted": 0, "ignored": false, "commits": 1"#) == " 1 commit that no branch or tag has will be lost.")
        #expect(try words(#""uncommitted": 1, "ignored": false, "commits": 2"#) == " 2 commits that no branch or tag has will be lost. Uncommitted work in 1 file will be lost.")
        #expect(try words(#""uncommitted": 0, "ignored": false"#) == " Comet could not check for commits that no branch or tag has. Any it has will be lost.")
    }

    @Test func `a removed worktree closes its tab once confirmed`() throws {
        let store = store()
        store.checkWorktree(tabId: "t")
        let check = try #require(try sent(store).first)
        #expect((check["type"] as? String, check["tabId"] as? String) == ("worktree.check", "t"))
        let reqId = try #require(check["reqId"] as? String)
        #expect(store.worktreeRemovals == ["t": .checking(reqId: reqId)])
        store.removeWorktree(tabId: "t")
        #expect(try sent(store).count == 1, "nothing goes before the core said what is lost")
        store.handleIncoming(try losses(#""branch": "side", "uncommitted": 2, "ignored": false"#, reqId: "stale"))
        #expect(store.worktreeRemovals["t"]?.losses == nil)
        store.handleIncoming(try losses(#""branch": "side", "uncommitted": 2, "ignored": false"#, reqId: reqId))
        #expect(store.worktreeRemovals["t"]?.losses?.uncommitted == 2)

        store.removeWorktree(tabId: "t")
        let remove = try #require(try sent(store).last)
        #expect((remove["type"] as? String, remove["tabId"] as? String) == ("worktree.remove", "t"))
        #expect(store.worktreeRemovals["t"]?.isWorking == true)
        store.handleIncoming(try JSONDecoder().decode(IncomingMessage.self, from: Data(#"{"type": "worktree.removed", "tabId": "t"}"#.utf8)))
        #expect(store.worktreeRemovals.isEmpty)
        #expect(store.tabs.map(\.id) == ["u"])
        let save = try #require(try sent(store).last)
        #expect(save["type"] as? String == "tabs.save")
        #expect((save["tabs"] as? [[String: Any]])?.map { $0["id"] as? String } == ["u"])
    }

    @Test func `the open thread closes with its tab, and what sits over it too`() {
        let removed = IncomingMessage.worktreeRemoved(tabId: "t")
        let closed = IncomingMessage.tabs(tabs: [TabInfo(id: "u", title: "Web", project: "/Users/me/web", agent: .claude)], active: "u")
        for gone in [removed, closed] {
            let store = store()
            func leave(_ nav: inout Navigation<String>) { nav.leaveClosedTabs(on: store) { $0 == "settings" ? nil : $0 } }
            var nav = Navigation<String>()
            nav.path = [.thread("t"), .review(tabId: "t", scope: .git)]
            nav.sheet = "t"
            leave(&nav)
            #expect(nav.tabId == "t" && nav.sheet == "t", "its tab is still open")
            store.handleIncoming(gone)
            var other = nav, settings = nav
            other.path = [.thread("u")]
            settings.sheet = "settings"
            leave(&nav)
            #expect(nav.path.isEmpty && nav.sheet == nil)
            leave(&other)
            #expect(other.tabId == "u" && other.sheet == nil)
            leave(&settings)
            #expect(settings.path.isEmpty && settings.sheet == "settings", "a sheet that is not about the thread stays")
        }
    }

    @Test func `a core that closes the tab itself gets no save of it`() throws {
        let store = store()
        store.handleIncoming(.tabs(tabs: [store.tabs[1]], active: "u"))
        store.sentForTesting = []
        store.handleIncoming(.worktreeRemoved(tabId: "t"))
        #expect(try sent(store).isEmpty)
        #expect(store.tabs.map(\.id) == ["u"] && store.coreActiveTabId == "u")
    }

    private func ask(_ store: CometStore, _ tabId: String) throws {
        store.checkWorktree(tabId: tabId)
        store.handleIncoming(try losses(#""branch": "side", "uncommitted": 0, "ignored": false"#, tabId: tabId, reqId: try sent(store).last?["reqId"] as? String))
    }

    @Test func `the removal goes though the alert took its question away first, and goes once`() throws {
        let store = store()
        try ask(store, "t")
        store.dropWorktreeQuestion(tabId: "t")
        store.sentForTesting = []
        store.removeWorktree(tabId: "t")
        store.removeWorktree(tabId: "t")
        #expect(try sent(store).map { $0["type"] as? String } == ["worktree.remove"])
    }

    @Test func `each tab has a removal of its own`() throws {
        let store = store()
        try ask(store, "t")
        store.removeWorktree(tabId: "t")
        try ask(store, "u")
        #expect(store.worktreeRemovals["t"]?.isWorking == true && store.worktreeRemovals["u"]?.losses != nil)
        store.dropWorktreeQuestion(tabId: "u")
        try ask(store, "u")
        store.handleIncoming(.worktreeRemoved(tabId: "t"))
        #expect(store.worktreeRemovals.keys.sorted() == ["u"] && store.worktreeRemovals["u"]?.losses != nil)
    }

    @Test func `the core's no to a check or a removal ends the wait and is shown`() throws {
        let store = store()
        store.checkWorktree(tabId: "t")
        var reqId = try #require(try sent(store).last?["reqId"] as? String)
        store.handleIncoming(.error(message: "The worktree is locked.", detail: nil, reqId: reqId))
        #expect(store.worktreeRemovals.isEmpty)
        #expect(store.notice?.message == "The worktree is locked.")

        store.checkWorktree(tabId: "t")
        reqId = try #require(try sent(store).last?["reqId"] as? String)
        store.handleIncoming(try losses(#""branch": "side", "uncommitted": 0, "ignored": false"#, reqId: reqId))
        store.removeWorktree(tabId: "t")
        reqId = try #require(try sent(store).last?["reqId"] as? String)
        store.handleIncoming(.error(message: "Another thread works in it.", detail: nil, reqId: reqId))
        #expect(store.worktreeRemovals.isEmpty)
        #expect(store.notice?.message == "Another thread works in it.")
        #expect(store.tabs.count == 2)
    }

    @Test func `a closed sheet takes the question away, and a removal on its way goes on`() throws {
        let store = store()
        store.checkWorktree(tabId: "t")
        store.dropWorktreeQuestion(tabId: "t")
        #expect(store.worktreeRemovals.isEmpty)
        store.checkWorktree(tabId: "t")
        let reqId = try #require(try sent(store).last?["reqId"] as? String)
        store.handleIncoming(try losses(#""branch": "side", "uncommitted": 0, "ignored": false"#, reqId: reqId))
        store.removeWorktree(tabId: "t")
        store.dropWorktreeQuestion(tabId: "t")
        #expect(store.worktreeRemovals["t"]?.isWorking == true)
    }

    @Test func `a lost connection ends the wait`() {
        let store = store()
        store.checkWorktree(tabId: "t")
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(store.worktreeRemovals.isEmpty)
        store.checkWorktree(tabId: "t")
        #expect(store.worktreeRemovals.isEmpty, "nothing was asked")
        #expect(store.notice?.message == CometStore.unreachable)
    }
}
