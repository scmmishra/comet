import Foundation
import Testing
@testable import CometKit

@MainActor
struct CometStorePagesTests {
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
    private let tabs = [
        TabInfo(id: "front", title: "Front", project: "/repo/desk", agent: .claude),
        TabInfo(id: "t1", title: "One", project: "/repo/desk", agent: .claude),
    ]

    private func store(features: Set<String> = [CometProtocol.threadLoad, CometProtocol.threadPages]) -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: features))
        store.handleIncoming(.tabs(tabs: tabs, active: "front"))
        store.sentForTesting = []
        return store
    }

    private func sent(_ store: CometStore) throws -> [[String: Any]] {
        try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
            .filter { $0["type"] as? String != "project.get" }
    }

    private func text(_ id: String) -> ThreadItem {
        .text(id: id, text: id, done: true, at: nil, interrupted: nil)
    }

    private func user(_ id: String) -> ThreadItem {
        .user(id: id, text: id, images: [], at: nil, steered: nil, waiting: nil)
    }

    private func ids(_ store: CometStore) -> [String] {
        store.session(for: "t1").items.map(\.id)
    }

    // The older page the store last asked for, and the request id to answer it with.
    private func lastOlder(_ store: CometStore) throws -> (before: String, reqId: String) {
        let message = try #require(try sent(store).last { $0["type"] as? String == "thread.older" })
        return (try #require(message["before"] as? String), try #require(message["reqId"] as? String))
    }

    @Test func `Up and Down go on from the same prompt when older ones load or a new one arrives`() throws {
        let store = store()
        store.openTab("t1")
        func shown(_ keys: [Bool]) -> [String] {
            keys.map { back in
                _ = store.recallPrompt(tabId: "t1", back: back)
                return store.draft(.thread("t1")).text
            }
        }
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u3"), user("u4")], context: nil, rows: nil, older: "u3"))
        #expect(shown([true, true, true]) == ["u4", "u3", "u3"])
        let sentTwice = ThreadItem.user(id: "again", text: "u3", images: [], at: nil, steered: nil, waiting: nil)
        store.handleIncoming(.sessionOlder(tabId: "t1", before: "u3", older: nil, items: [user("u1"), user("u2"), sentTwice]))
        #expect(shown([true, true, false, false, false]) == ["u2", "u1", "u2", "u3", "u4"])
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(user("u5"))))
        #expect(shown([true, false, false, false]) == ["u3", "u4", "u5", ""])
    }

    @Test func `a thread asks for its end first, then each older page in the background, until it is whole`() throws {
        let store = store()
        store.openTab("t1")
        let load = try #require(try sent(store).first)
        #expect(load["type"] as? String == "thread.load")
        #expect(load["turns"] as? Int == CometStore.firstPageTurns)

        store.sentForTesting = []
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u3"), text("a3")], context: nil, rows: nil, older: "u3"))
        #expect(store.session(for: "t1").older == "u3")
        #expect(try lastOlder(store).before == "u3")

        store.sentForTesting = []
        store.handleIncoming(.sessionOlder(tabId: "t1", before: "u3", older: "u2", items: [user("u2"), text("a2")]))
        #expect(ids(store) == ["u2", "a2", "u3", "a3"])
        #expect(try lastOlder(store).before == "u2")

        store.sentForTesting = []
        store.handleIncoming(.sessionOlder(tabId: "t1", before: "u2", older: nil, items: [user("u1"), text("a1")]))
        #expect(ids(store) == ["u1", "a1", "u2", "a2", "u3", "a3"])
        #expect(store.session(for: "t1").older == nil)
        #expect(try sent(store).isEmpty)
    }

    @Test func `against a core without pages, a thread loads whole`() throws {
        let store = store(features: [CometProtocol.threadLoad])
        store.openTab("t1")
        let load = try #require(try sent(store).first)
        #expect(load["type"] as? String == "thread.load")
        #expect(load["turns"] == nil)
        store.sentForTesting = []
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u1")], context: nil, rows: nil))
        #expect(try sent(store).isEmpty)
        #expect(store.session(for: "t1").older == nil)
    }

    @Test func `a page goes above the live items, and an item a live event already brought keeps its copy and takes the page's place`() throws {
        let store = store()
        store.openTab("t1")
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u2"), text("a2")], context: nil, rows: nil, older: "u2"))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(.text(id: "a1", text: "settled later", done: true, at: nil, interrupted: nil))))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(text("live"))))
        #expect(ids(store) == ["u2", "a2", "a1", "live"])

        store.handleIncoming(.sessionOlder(tabId: "t1", before: "u2", older: nil, items: [user("u1"), text("a1")]))
        #expect(ids(store) == ["u1", "a1", "u2", "a2", "live"])
        guard case .text(_, let kept, _, _, _) = store.session(for: "t1").items[1] else { Issue.record("Expected the reply"); return }
        #expect(kept == "settled later")
    }

    @Test func `leaving the thread stops asking, and coming back goes on from what the phone holds`() throws {
        let store = store()
        store.openTab("t1")
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u3")], context: nil, rows: nil, older: "u3"))
        store.leaveTab()
        store.sentForTesting = []
        store.handleIncoming(.sessionOlder(tabId: "t1", before: "u3", older: "u2", items: [user("u2")]))
        #expect(ids(store) == ["u2", "u3"])
        #expect(try sent(store).isEmpty, "a thread not on screen asks for nothing")

        store.openTab("t1")
        #expect(try sent(store).map { $0["type"] as? String } == ["thread.older"])
        #expect(try lastOlder(store).before == "u2")
    }

    @Test func `an answer to a page no longer asked for is dropped, and a whole history ends the paging`() throws {
        let store = store()
        store.openTab("t1")
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u3")], context: nil, rows: nil, older: "u3"))
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("r1")], context: nil, rows: nil))
        store.handleIncoming(.sessionOlder(tabId: "t1", before: "u3", older: "u2", items: [user("u2")]))
        #expect(ids(store) == ["r1"])
        #expect(store.session(for: "t1").older == nil)
    }

    @Test func `a reconnect loads the thread on screen in pages again`() throws {
        let store = store()
        store.openTab("t1")
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u3")], context: nil, rows: nil, older: "u3"))
        store.handleConnectionEvent(.reconnecting(reason: "The network connection was lost."))
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.threadLoad, CometProtocol.threadPages]))
        store.sentForTesting = []
        store.handleIncoming(.sessionOlder(tabId: "t1", before: "u3", older: nil, items: [user("u2")]))
        #expect(ids(store) == ["u3"], "the old connection's page never comes")
        store.handleIncoming(.tabs(tabs: tabs, active: "front"))
        let load = try #require(try sent(store).first)
        #expect(load["type"] as? String == "thread.load")
        #expect(load["turns"] as? Int == CometStore.firstPageTurns)
        store.sentForTesting = []
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u3")], context: nil, rows: nil, older: "u3"))
        #expect(try lastOlder(store).before == "u3")
    }

    private func reconnect(_ store: CometStore) {
        store.handleConnectionEvent(.reconnecting(reason: "The network connection was lost."))
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.threadLoad, CometProtocol.threadPages]))
        store.handleIncoming(.tabs(tabs: tabs, active: "front"))
        store.sentForTesting = []
    }

    @Test func `after a reconnect a whole thread keeps its older items, takes the page's copy of the newest, and asks for no page`() throws {
        let store = store()
        store.openTab("t1")
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u1"), text("a1"), user("u2"), text("a2")], context: nil, rows: nil, older: nil))
        reconnect(store)
        let changed = ThreadItem.text(id: "a2", text: "changed while away", done: true, at: nil, interrupted: nil)
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u2"), changed, user("u3")], context: nil, rows: nil, older: "u2"))
        #expect(store.session(for: "t1").items == [user("u1"), text("a1"), user("u2"), changed, user("u3")])
        #expect(store.session(for: "t1").older == nil)
        #expect(try sent(store).allSatisfy { $0["type"] as? String != "thread.older" })
    }

    @Test func `after a reconnect a thread still in pages keeps what it holds and asks on from its oldest item`() throws {
        let store = store()
        store.openTab("t1")
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u3"), text("a3")], context: nil, rows: nil, older: "u3"))
        store.handleIncoming(.sessionOlder(tabId: "t1", before: "u3", older: "u2", items: [user("u2"), text("a2")]))
        reconnect(store)
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u3"), text("a3"), user("u4")], context: nil, rows: nil, older: "u3"))
        #expect(ids(store) == ["u2", "a2", "u3", "a3", "u4"])
        #expect(try lastOlder(store).before == "u2")
    }

    @Test func `after a reconnect a held item that was still open makes the page replace the thread`() throws {
        let store = store()
        store.openTab("t1")
        let running = ThreadItem.tool(id: "run", name: "Bash", summary: "cargo test", file: nil, edits: nil, result: nil, kind: "command", label: "")
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u1"), running, user("u2")], context: nil, rows: nil, older: nil))
        reconnect(store)
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u2"), text("a2")], context: nil, rows: nil, older: "u2"))
        #expect(ids(store) == ["u2", "a2"])
        #expect(try lastOlder(store).before == "u2")
    }

    @Test func `a page that starts at an item the phone does not hold replaces the thread`() throws {
        let store = store()
        store.openTab("t1")
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u1"), text("a1")], context: nil, rows: nil, older: nil))
        reconnect(store)
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("n5"), text("n6")], context: nil, rows: nil, older: "n5"))
        #expect(ids(store) == ["n5", "n6"])
        #expect(try lastOlder(store).before == "n5")
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("w1")], context: nil, rows: nil, older: nil))
        #expect(ids(store) == ["w1"], "a whole history replaces the thread")
    }

    @Test func `a page the core cannot find stops the paging, and a page too large to read is passed over`() throws {
        let store = store()
        store.openTab("t1")
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [user("u3")], context: nil, rows: nil, older: "u3"))
        let first = try lastOlder(store)
        store.sentForTesting = []
        store.handleConnectionEvent(.unreadable(UnreadableFrame(reason: .tooLarge(bytes: 30_000_000), type: "session.older", tabId: "t1", before: first.before, older: "u2")))
        #expect(store.session(for: "t1").older == "u2")
        let second = try lastOlder(store)
        #expect(second.before == "u2")

        store.handleIncoming(.error(message: "Comet could not find that part of the thread. Open it again.", detail: nil, reqId: second.reqId))
        #expect(store.session(for: "t1").older == nil)
        #expect(store.session(for: "t1").olderRequest == nil)
    }

    @Test func `the head of a page names its cursors`() {
        let frame = UnreadableFrame.peek(Data(#"{"type":"session.older","tabId":"t1","before":"u9","older":"u4","items":[{"type":"tool","id":"huge"#.utf8), reason: .malformed)
        #expect(frame.before == "u9")
        #expect(frame.older == "u4")
    }

    @Test func `a fold draws once one of its items arrives, and dims above a finished compaction`() {
        var s = TabSessionState()
        s.items = [text("t1"), .compaction(id: "c", status: "done", preTokens: nil, postTokens: nil, error: nil), user("u2"), text("a2")]
        s.rows = [
            .item(id: "u0"), .fold(id: "fold:u0", rows: [.item(id: "t0")], durationMs: 1, stopped: false),
            .fold(id: "fold:u1", rows: [.item(id: "t0"), .item(id: "t1")], durationMs: 1, stopped: false),
            .item(id: "c"), .item(id: "u2"), .item(id: "a2"),
        ]
        #expect(s.lines.map(\.id) == ["fold:u1", "c", "u2", "a2"])
        #expect(s.lines.map(\.summarized) == [true, false, false, false])
    }
}
