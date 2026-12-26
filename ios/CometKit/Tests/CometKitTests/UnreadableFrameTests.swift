import Foundation
import Testing
@testable import CometKit

@MainActor
struct UnreadableFrameTests {
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")

    private func store() -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me"))
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "t1", title: "One", project: "/Users/me/desk", agent: .claude)], active: "t1"))
        return store
    }

    @Test func `the head of a frame names its type and tab, and a frame with neither names nothing`() {
        let history = Data(#"{"type":"session.history","tabId":"t1","items":[{"type":"text","id":"a","text":"\"type\":\"other\""}]}"#.utf8)
        #expect(UnreadableFrame.peek(history, reason: .malformed) == UnreadableFrame(reason: .malformed, type: "session.history", tabId: "t1"))
        let late = Data((#"{"items":[""# + String(repeating: "x", count: 600) + #""],"type":"session.history","tabId":"t1"}"#).utf8)
        #expect(UnreadableFrame.peek(late, reason: .malformed) == UnreadableFrame(reason: .malformed, type: nil, tabId: nil))
        #expect(UnreadableFrame.peek(Data("not json".utf8), reason: .malformed).isHistory == false)
    }

    @Test func `a history too large to load raises a notice and ends the thread's loading with an error`() {
        let store = store()
        store.handleConnectionEvent(.unreadable(UnreadableFrame(reason: .tooLarge(bytes: 30_000_000), type: "session.history", tabId: "t1")))
        #expect(store.notice?.message == "A message from the Mac was too large to load.")
        #expect(store.notice?.kind == .error)
        #expect(store.session(for: "t1").historyError == "This thread is too large to load on this device.")
        #expect(store.session(for: "t1").history == .notLoaded)
    }

    @Test func `any frame too large to load raises a notice, and leaves the threads alone`() {
        let store = store()
        store.handleConnectionEvent(.unreadable(UnreadableFrame(reason: .tooLarge(bytes: 30_000_000), type: "review", tabId: "t1")))
        #expect(store.notice?.message == "A message from the Mac was too large to load.")
        #expect(store.session(for: "t1").historyError == nil)
    }

    @Test func `a malformed frame raises no notice, unless it was a thread's history`() {
        let store = store()
        store.handleConnectionEvent(.unreadable(UnreadableFrame(reason: .malformed, type: "agents", tabId: nil)))
        #expect(store.notice == nil)
        store.handleConnectionEvent(.unreadable(UnreadableFrame(reason: .malformed, type: "session.history", tabId: "t1")))
        #expect(store.notice == nil)
        #expect(store.session(for: "t1").historyError == "Comet could not read this thread from your Mac.")
    }

    @Test func `a retry clears the error, and a history that arrives clears it too`() {
        let store = store()
        let failed = UnreadableFrame(reason: .malformed, type: "session.history", tabId: "t1")
        store.handleConnectionEvent(.unreadable(failed))
        store.retryHistory(tabId: "t1")
        #expect(store.session(for: "t1").historyError == nil)

        store.handleConnectionEvent(.unreadable(failed))
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [], context: nil, rows: nil))
        #expect(store.session(for: "t1").historyError == nil)
        #expect(store.session(for: "t1").history == .loaded)
    }
}
