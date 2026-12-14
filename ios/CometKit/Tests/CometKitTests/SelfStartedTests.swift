import Foundation
import Testing
@testable import CometKit

@MainActor
struct SelfStartedTests {
    private func item(_ json: String) throws -> ThreadItem {
        try JSONDecoder().decode(ThreadItem.self, from: Data(json.utf8))
    }

    @Test func `a user item the agent started itself is not a user message`() throws {
        #expect(try item(#"{"type": "user", "id": "self-started:a", "text": "A background command ended.", "selfStarted": true, "at": 5}"#)
            == .selfStarted(id: "self-started:a", text: "A background command ended.", at: 5))
        #expect(try item(#"{"type": "user", "id": "u", "text": "Hi", "selfStarted": false}"#)
            == .user(id: "u", text: "Hi", images: [], at: nil, steered: nil, waiting: nil))
    }

    @Test func `a self-started turn is not the user's activity on the home row`() {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sessions["t1"] = TabSessionState()
        store.sessions["t1"]?.items = [
            .user(id: "u", text: "Hi", images: [], at: 1_000, steered: nil, waiting: nil),
            .selfStarted(id: "s", text: "A background command ended.", at: 9_000),
        ]
        #expect(store.lastActivity(for: "t1") == Date(timeIntervalSince1970: 1))
    }

    @Test func `the thread draws a self-started item where the rows place it, and flat without rows`() {
        var session = TabSessionState()
        session.items = [.selfStarted(id: "s", text: "Report", at: nil), .text(id: "a", text: "Done", done: true, at: nil, interrupted: nil)]
        #expect(session.lines.map(\.id) == ["s", "a"])
        session.rows = [.item(id: "s"), .item(id: "a")]
        #expect(session.lines.map(\.id) == ["s", "a"])
    }
}
