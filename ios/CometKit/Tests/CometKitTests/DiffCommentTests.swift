import Foundation
import Testing
@testable import CometKit

// The texts are the ones the Mac app's tests in `native/src/panel/comments.rs` pin, so an agent reads one format.
@MainActor
struct DiffCommentTests {
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")

    // Lines: 0 " one", 1 "-old", 2 "+two", 3 "+three", 4 " four".
    private func file(_ patch: String = "--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1,3 +1,4 @@\n one\n-old\n+two\n+three\n four\n") throws -> ReviewFile {
        ReviewFile(patchFile: try #require(UnifiedDiff.parse(patch).first))
    }

    private func comment(_ from: Int, _ to: Int, _ text: String) throws -> DiffComment {
        let file = try file()
        var picked = DiffSelection(line: from)
        picked.tap(to)
        return try #require(DiffComment(on: picked, of: file.hunks[0], path: file.path, text: text))
    }

    @Test func `a comment says its file, its lines, what they hold and the words`() throws {
        #expect(try comment(2, 2, " Name it better\n").message == "Comment on `src/a.rs`, line 2:\n```diff\n+two\n```\nName it better")
        #expect(try comment(1, 1, "Why").message == "Comment on `src/a.rs`, old line 2:\n```diff\n-old\n```\nWhy")
        #expect(try comment(3, 1, "Too much").message == "Comment on `src/a.rs`, old line 2 to line 3:\n```diff\n-old\n+two\n+three\n```\nToo much")
        #expect(try comment(2, 4, "Split").message == "Comment on `src/a.rs`, lines 2-4:\n```diff\n+two\n+three\n four\n```\nSplit")
        let file = try file()
        #expect(DiffComment(on: DiffSelection(line: 2), of: file.hunks[0], path: file.path, text: "  \n") == nil, "a comment with no words is none")
    }

    @Test func `the fence grows past the backticks it holds`() throws {
        let file = try file("--- a/a.rs\n+++ b/a.rs\n@@ -1 +1,2 @@\n x\n+/// ```rust\n")
        let comment = try #require(DiffComment(on: DiffSelection(line: 1), of: file.hunks[0], path: "a.rs", text: "Drop"))
        #expect(comment.message == "Comment on `a.rs`, line 2:\n````diff\n+/// ```rust\n````\nDrop")
    }

    @Test func `a tap picks a line, a second one ends the range, and a third starts over`() {
        var picked = DiffSelection(line: 4)
        #expect(picked.lines == 4...4)
        picked.tap(2)
        #expect(picked.lines == 2...4)
        picked.tap(3)
        #expect(picked.lines == 3...3)
        picked.tap(3)
        #expect(picked.lines == 3...3)
        picked.tap(6)
        #expect(picked.lines == 3...6)
    }

    private func store() throws -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: []))
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "t1", title: "Fix it", project: "/d", agent: .claude), TabInfo(id: "t2", title: "Other", project: "/d", agent: .claude)], active: "t1"))
        store.sentForTesting = []
        return store
    }

    private func texts(_ store: CometStore) throws -> [String] {
        try (store.sentForTesting ?? []).compactMap { try (JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any])?["text"] as? String }
    }

    @Test func `comments go in front of the next message of their thread, once`() throws {
        let store = try store()
        let first = try comment(2, 2, "Name it better"), second = try comment(1, 1, "Why")
        store.addComment(first, tabId: "t1")
        store.addComment(second, tabId: "t1")
        store.drafts["t2"] = ComposerDraft(text: "Unrelated")
        store.sendDraft(tabId: "t2")
        store.drafts["t1"] = ComposerDraft(text: "Then ship")
        store.sendDraft(tabId: "t1")
        #expect(try texts(store) == ["Unrelated", "\(first.message)\n\n\(second.message)\n\nThen ship"])
        #expect(store.comments(tabId: "t1").isEmpty)
        #expect(!store.canSendDraft(tabId: "t1"))
    }

    @Test func `comments alone are enough to send, and a removed one does not go`() throws {
        let store = try store()
        let kept = try comment(2, 2, "Name it better"), removed = try comment(1, 1, "Why")
        #expect(!store.canSendDraft(tabId: "t1"))
        store.addComment(kept, tabId: "t1")
        store.addComment(removed, tabId: "t1")
        store.removeComment(removed.id, tabId: "t1")
        #expect(store.canSendDraft(tabId: "t1"))
        store.sendDraft(tabId: "t1")
        #expect(try texts(store) == [kept.message])
    }

    @Test func `with no connection the comments stay, and they go with their tab`() throws {
        let store = try store()
        store.addComment(try comment(2, 2, "Name it better"), tabId: "t1")
        store.connectionState = .disconnected(mac, reason: "Gone")
        store.sendDraft(tabId: "t1")
        #expect(store.comments(tabId: "t1").count == 1)
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "t2", title: "Other", project: "/d", agent: .claude)], active: "t2"))
        #expect(store.comments(tabId: "t1").isEmpty)
    }

    @Test func `a commented line is known by its file and its place`() throws {
        let comment = try comment(3, 1, "Too much")
        #expect(comment.covers(DiffLine(.del, "old", old: 2), of: "src/a.rs"))
        #expect(comment.covers(DiffLine(.add, "two", new: 2), of: "src/a.rs"))
        #expect(!comment.covers(DiffLine(.same, "one", old: 1, new: 1), of: "src/a.rs"))
        #expect(!comment.covers(DiffLine(.del, "old", old: 2), of: "src/b.rs"))
    }
}
