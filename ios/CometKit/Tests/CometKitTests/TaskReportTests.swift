import Foundation
import Testing
@testable import CometKit

@MainActor
struct TaskReportTests {
    private func item(_ json: String) throws -> ThreadItem {
        try JSONDecoder().decode(ThreadItem.self, from: Data(json.utf8))
    }

    @Test func `a task's report is not a user message`() throws {
        #expect(try item(#"{"type": "user", "id": "r", "text": "Comet: The Codex subagent “Fix it” finished.", "task": true, "at": 5}"#)
            == .taskReport(id: "r", text: "Comet: The Codex subagent “Fix it” finished."))
        for fields in ["", #", "task": false"#] {
            #expect(try item(#"{"type": "user", "id": "u", "text": "Hi"\#(fields)}"#)
                == .user(id: "u", text: "Hi", images: [], at: nil, steered: nil, waiting: nil))
        }
    }

    @Test func `a task's report is not the user's activity on the home row`() {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sessions["t1"] = TabSessionState()
        store.sessions["t1"]?.items = [
            .user(id: "u", text: "Hi", images: [], at: 1_000, steered: nil, waiting: nil),
            .taskReport(id: "r", text: "Comet: The Codex subagent “Fix it” finished."),
        ]
        #expect(store.lastActivity(for: "t1") == Date(timeIntervalSince1970: 1))
    }
}
