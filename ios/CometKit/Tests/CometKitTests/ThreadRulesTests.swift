import Foundation
import Testing
@testable import CometKit

struct ThreadRulesTests {
    private func tool(kind: String, edits: [TextEditItem]? = nil, output: String?) -> ThreadItem {
        .tool(id: "t", name: "Tool", summary: "s", file: nil, edits: edits, result: output.map { ToolResult(output: $0, isError: false) }, kind: kind, label: "Ran it")
    }

    @Test func `a step opens only when it has something to show`() {
        #expect(tool(kind: "command", output: nil).hasDetail, "a command shows its line before it has output")
        #expect(tool(kind: "read", output: "line").hasDetail)
        #expect(!tool(kind: "read", output: "").hasDetail && !tool(kind: "read", output: nil).hasDetail)
        #expect(tool(kind: "edit", edits: [TextEditItem(before: "", after: "new")], output: nil).hasDetail)
        #expect(!tool(kind: "edit", edits: [TextEditItem(before: "", after: "")], output: "").hasDetail)
        #expect(ThreadItem.thinking(id: "th", text: "Why", kind: "thought", label: "Why").hasDetail)
        #expect(![nil, ""].contains { ThreadItem.thinking(id: "th", text: $0, kind: "thought", label: "Why").hasDetail })
    }

    @Test func `only the latest changes can be reviewed`() {
        var session = TabSessionState()
        #expect(session.reviewableChanges == nil)
        session.items = [.changes(id: "c1", files: []), .user(id: "u", text: "Go", images: [], at: nil, steered: nil, waiting: nil), .changes(id: "c2", files: []), .text(id: "a", text: "Ok", done: true, at: nil, interrupted: nil)]
        #expect(session.reviewableChanges == "c2")
    }

    @Test func `a question waits behind a permission`() {
        func permission(answered: Bool) -> ThreadItem {
            .permission(id: "p", requestId: "rp", tool: "Bash", kind: "command", detail: "ls", reason: nil, allowSession: false, answered: answered)
        }
        var session = TabSessionState()
        session.items = [.question(id: "q", requestId: "rq", questions: [], answered: nil), permission(answered: false)]
        #expect(session.askedQuestion == nil && session.pendingQuestion != nil)
        session.items[1] = permission(answered: true)
        #expect(session.askedQuestion?.requestId == "rq")
    }
}
