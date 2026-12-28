import Foundation
import Testing
@testable import CometKit

@MainActor
struct ReviewTests {
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
    private let patch = "diff --git a/a.txt b/a.txt\\n--- a/a.txt\\n+++ b/a.txt\\n@@ -1 +1 @@\\n-old\\n+new\\n"

    private func store() -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me"))
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "t1", title: "One", project: "/Users/me/desk", agent: .claude)], active: "t1"))
        store.sentForTesting = []
        return store
    }

    private func sent(_ store: CometStore) throws -> [[String: Any]] {
        try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
    }

    private func reviewsAsked(_ store: CometStore) throws -> [[String: Any]] {
        try sent(store).filter { $0["type"] as? String == "review.get" }
    }

    private func reply(_ store: CometStore, scope: String = "git", rev: String, unchanged: Bool = false, files: String? = nil) throws {
        let reqId = try #require(store.reviews["t1"]).reqId
        let list = files ?? #"[{"path": "a.txt", "status": "modified", "additions": 1, "deletions": 1, "patch": "\#(patch)"}]"#
        store.handleIncoming(try JSONDecoder().decode(IncomingMessage.self, from: Data("""
        {"type": "review", "tabId": "t1", "scope": "\(scope)", "dir": "/Users/me/desk", "rev": "\(rev)", "unchanged": \(unchanged), "reqId": "\(reqId)", "files": \(unchanged ? "[]" : list)}
        """.utf8)))
    }

    @Test func `a review loads, then asks again with its rev and keeps its files when unchanged`() throws {
        let store = store()
        store.requestReview(tabId: "t1", scope: .git)
        #expect(store.reviews["t1"]?.phase == .loading)
        var asked = try sent(store)
        #expect(asked.first?["type"] as? String == "review.get")
        #expect(asked.first?["scope"] as? String == "git")
        #expect(asked.first?["rev"] == nil)

        try reply(store, rev: "r1")
        let review = try #require(store.reviews["t1"])
        #expect(review.phase == .loaded)
        #expect(review.files.map(\.path) == ["a.txt"])
        #expect(review.files[0].hunks.first?.lines.map(\.text) == ["old", "new"])
        #expect((review.additions, review.deletions) == (1, 1))

        store.sentForTesting = []
        store.requestReview(tabId: "t1", scope: .git)
        #expect(store.reviews["t1"]?.phase == .loaded, "the shown review stays while the core checks it")
        asked = try sent(store)
        #expect(asked.first?["rev"] as? String == "r1")
        try reply(store, rev: "r1", unchanged: true)
        #expect(store.reviews["t1"]?.files.map(\.path) == ["a.txt"])
    }

    @Test func `another scope starts over, with no rev`() throws {
        let store = store()
        store.requestReview(tabId: "t1", scope: .git)
        try reply(store, rev: "r1")
        store.sentForTesting = []
        store.requestReview(tabId: "t1", scope: .turn)
        #expect(store.reviews["t1"]?.phase == .loading)
        #expect(store.reviews["t1"]?.files.isEmpty == true)
        #expect(try sent(store).first?["rev"] == nil)
        #expect(ReviewScope.allCases == [.thread, .git, .branch, .turn])
        #expect(ReviewScope.allCases.map(\.displayName) == ["Thread changes", "Git changes", "Branch changes", "Last turn changes"])
    }

    @Test func `a reply to an older request, or for another scope, is ignored`() throws {
        let store = store()
        store.requestReview(tabId: "t1", scope: .git)
        let first = try #require(store.reviews["t1"]).reqId
        store.requestReview(tabId: "t1", scope: .git)
        store.handleIncoming(.review(tabId: "t1", scope: "git", dir: "/Users/me/desk", files: [], rev: "old", unchanged: false, reqId: first))
        #expect(store.reviews["t1"]?.phase == .loading)
        try reply(store, scope: "turn", rev: "x")
        #expect(store.reviews["t1"]?.phase == .loading)
    }

    @Test func `an error for the review's request fails the review, not the toast`() throws {
        let store = store()
        store.requestReview(tabId: "t1", scope: .git)
        let reqId = try #require(store.reviews["t1"]).reqId
        store.handleIncoming(.error(message: "Review could not read the changes.", detail: nil, reqId: reqId))
        #expect(store.reviews["t1"]?.phase == .failed("Review could not read the changes."))
        #expect(store.notice == nil)
        store.requestReview(tabId: "t1", scope: .git)
        #expect(store.reviews["t1"]?.phase == .loading, "Retry shows the spinner again")
    }

    @Test func `a view that stops watching late leaves the watch of the view that replaced it`() throws {
        let store = store()
        let old = UUID(), new = UUID()
        store.watchReview(token: old, tabId: "t1", scope: .git)
        store.watchReview(token: new, tabId: "t1", scope: .git)
        store.unwatchReview(token: old)
        store.sentForTesting = []
        store.handleIncoming(.tabMoved(tabId: "t1", project: "/Users/me/desk-wt"))
        #expect(try reviewsAsked(store).count == 1)

        store.unwatchReview(token: new)
        store.sentForTesting = []
        store.handleIncoming(.tabMoved(tabId: "t1", project: "/Users/me/desk"))
        #expect(try reviewsAsked(store).isEmpty)
        #expect(store.reviews["t1"] == nil)
    }

    @Test func `a watched review loads afresh when its thread moves, in the scope last asked for`() throws {
        let store = store()
        store.watchReview(token: UUID(), tabId: "t1", scope: .git)
        store.watchReview(token: UUID(), tabId: "t1", scope: .branch)
        try reply(store, scope: "branch", rev: "r1")
        store.sentForTesting = []
        store.handleIncoming(.tabMoved(tabId: "t1", project: "/Users/me/desk-wt"))
        let asked = try reviewsAsked(store)
        #expect(asked.map { $0["scope"] as? String } == ["branch"])
        #expect(asked.first?["rev"] == nil)
        #expect(store.reviews["t1"]?.phase == .loading)
    }

    @Test func `a watched review loads once more after a reconnect, with no rev, once the tabs come`() throws {
        let store = store()
        store.watchReview(token: UUID(), tabId: "t1", scope: .git)
        store.watchReview(token: UUID(), tabId: "t1", scope: .git)
        try reply(store, rev: "r1")
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me"))
        #expect(try reviewsAsked(store).isEmpty)

        let tabs = store.tabs
        store.handleIncoming(.tabs(tabs: tabs, active: "t1"))
        store.handleIncoming(.tabs(tabs: tabs, active: "t1"))
        let asked = try reviewsAsked(store)
        #expect(asked.count == 1)
        #expect(asked.first?["rev"] == nil)
        #expect(store.reviews["t1"]?.files.map(\.path) == ["a.txt"], "the shown review stays while the core sends it again")
    }

    @Test func `a closed tab's review is not asked for after a reconnect`() throws {
        let store = store()
        store.watchReview(token: UUID(), tabId: "t1", scope: .git)
        let tabs = store.tabs
        store.closeTab("t1")
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me"))
        store.sentForTesting = []
        store.handleIncoming(.tabs(tabs: tabs, active: "t1"))
        #expect(try reviewsAsked(store).isEmpty)
    }

    @Test func `a tab keeps its review scope until it closes`() {
        let store = store()
        let tabs = store.tabs
        #expect(store.reviewScope(for: "t1", default: .thread) == .thread)
        store.setReviewScope(.branch, for: "t1")
        #expect(store.reviewScope(for: "t1", default: .thread) == .branch)
        store.handleIncoming(.tabs(tabs: tabs, active: "t1"))
        #expect(store.reviewScope(for: "t1", default: .thread) == .branch)
        store.handleIncoming(.tabs(tabs: [], active: nil))
        #expect(store.reviewScopes.isEmpty)

        store.handleIncoming(.tabs(tabs: tabs, active: "t1"))
        store.setReviewScope(.turn, for: "t1")
        store.closeTab("t1")
        #expect(store.reviewScopes.isEmpty)
    }

    @Test func `the demo review adds up to the Space's counts`() throws {
        for worstCase in [false, true] {
            let store = CometStore(credentials: InMemoryCredentialStore())
            store.enableDemoMode(worstCase: worstCase)
            let tab = try #require(store.tabs.first)
            store.requestReview(tabId: tab.id, scope: .git)
            let review = try #require(store.reviews[tab.id])
            let changes = try #require(store.spaces[tab.project]?.changes)
            #expect(review.phase == .loaded)
            #expect((review.files.count, review.additions, review.deletions) == (changes.files, changes.additions, changes.deletions))
            for file in review.files where !file.hunks.isEmpty {
                let lines = file.hunks.flatMap(\.lines)
                #expect(lines.count { $0.kind == .add } == file.additions, "\(file.path)")
                #expect(lines.count { $0.kind == .del } == file.deletions, "\(file.path)")
            }
        }
    }
}
