import Foundation
import Observation
import Synchronization
import Testing
@testable import CometKit

@MainActor
struct SessionsTests {
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")

    private func store() -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: []))
        store.handleIncoming(.tabs(tabs: [
            TabInfo(id: "t1", title: "Fix the login form", project: "/Users/me/desk", agent: .claude),
            TabInfo(id: "t2", title: "Add tests", project: "/Users/me/desk", agent: .claude),
        ], active: "t1"))
        for id in ["t1", "t2"] {
            store.handleIncoming(.sessionHistory(tabId: id, items: [.text(id: "\(id)-a", text: "Hi", done: false, at: nil, interrupted: nil)], context: nil, rows: nil, older: nil))
        }
        return store
    }

    private func changes(_ read: @escaping () -> Void, after write: () -> Void) -> Bool {
        let changed = Mutex(false)
        withObservationTracking(read) { changed.withLock { $0 = true } }
        write()
        return changed.withLock { $0 }
    }

    @Test func `a delta redraws only what reads its own tab`() {
        let store = store()
        let delta = { (tab: String) in store.handleIncoming(.sessionEvent(tabId: tab, event: .textDelta(id: "\(tab)-a", delta: " there"))) }
        #expect(!changes({ _ = store.session(for: "t1") }, after: { delta("t2") }))
        #expect(!changes({ _ = store.sessions.lines("t1") }, after: { delta("t2") }))
        #expect(changes({ _ = store.session(for: "t1") }, after: { delta("t1") }))
        #expect(store.session(for: "t1").items.first == .text(id: "t1-a", text: "Hi there", done: false, at: nil, interrupted: nil))
    }

    @Test func `the attention dot redraws when a tab starts to need you, not on its text`() {
        let store = store()
        store.openTab("t1")
        let read = { _ = store.otherAttention(excluding: "t1") }
        #expect(!changes(read, after: { store.handleIncoming(.sessionEvent(tabId: "t2", event: .textDelta(id: "t2-a", delta: "!"))) }))
        #expect(changes(read, after: {
            store.handleIncoming(.sessionEvent(tabId: "t2", event: .item(.permission(id: "p", requestId: "r", tool: "Bash", kind: "command", detail: "ls", reason: nil, allowSession: false, answered: false))))
        }))
        #expect(store.otherAttention(excluding: "t1") == .needsYou)
    }

    @Test func `the lines are built once per change`() {
        let store = store()
        let first = store.sessions.lines("t1")
        #expect(store.sessions.lines("t1") == first)
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .textDelta(id: "t1-a", delta: " there")))
        #expect(store.sessions.lines("t1") == store.session(for: "t1").lines)
        #expect(store.sessions.lines("t1") != first)
        #expect(store.sessions.lines("missing").isEmpty)
    }
}

@MainActor
struct CodeBlockCacheTests {
    @Test func `a block drawn again is not coloured again, and only the last ones are kept`() {
        let cache = CodeBlockCache<String>()
        var coloured: [String] = []
        func draw(_ code: String, _ language: String? = "swift") { _ = cache.block(code, language: language) { coloured.append(code); return code } }
        for code in ["a", "b", "a"] { draw(code) }
        #expect(coloured == ["a", "b"])
        draw("a", "ruby")
        #expect(coloured == ["a", "b", "a"], "another language colours it anew")
        for n in 0..<62 { draw("\(n)") }
        coloured = []
        for code in ["b", "a"] { draw(code) }
        #expect(coloured == ["a"])
    }
}

@MainActor
struct ParsedMarkdownTests {
    @Test func `a reply keeps one entry, parsed again only when its text changes`() {
        let cache = ParsedMarkdown()
        let first = cache.blocks(id: "a", text: "Hello **there**")
        #expect(first == MarkdownBlocks.parse("Hello **there**"))
        #expect(cache.blocks(id: "a", text: "Hello **there**") == first)
        #expect(cache.blocks(id: "a", text: "Hello **there**, friend") == MarkdownBlocks.parse("Hello **there**, friend"))
        #expect(cache.blocks(id: "b", text: "# Title") == MarkdownBlocks.parse("# Title"))
    }
}
