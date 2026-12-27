import Foundation
import Testing
@testable import CometKit

// What an agent opened with `open_file` or `open_diff`.
struct OpenedTests {
    private func item(_ opened: String, isError: Bool = false, result: Bool = true) throws -> ThreadItem {
        let result = result ? #", "result": {"output": "", "isError": \#(isError)}"# : ""
        return try JSONDecoder().decode(ThreadItem.self, from: Data(#"{"type": "tool", "id": "t1", "name": "comet.open_file", "summary": "a.ts", "kind": "other", "label": "Opened a.ts"\#(result), "opened": \#(opened)}"#.utf8))
    }

    @Test func `a call says the file or the review it opened, once it worked`() throws {
        #expect(try item(#"{"kind": "file", "path": "src/a.ts", "line": 4}"#).opened == .file(FileReference(path: "src/a.ts", line: 4)))
        #expect(try item(#"{"kind": "review", "scope": "turn", "path": "src/a.ts"}"#).opened == .review(.turn, path: "src/a.ts"))
        #expect(try item(#"{"kind": "review", "scope": "git"}"#).opened == .review(.git))
        #expect(try item(#"{"kind": "file", "path": "a.ts"}"#, isError: true).opened == nil)
        #expect(try item(#"{"kind": "file", "path": "a.ts"}"#, result: false).opened == nil)
        #expect(try item(#"{"kind": "panel", "id": "x"}"#).opened == nil, "a newer core's kind leaves the step as it is")
        #expect(try item(#"{"kind": "review", "scope": "someday"}"#).opened == nil)
        #expect(OpenTarget.file(FileReference(path: "src/a.ts", line: 4)).label == "Open a.ts · L4")
        #expect(OpenTarget.review(.turn, path: "src/a.ts").label == "Review a.ts")
        #expect(OpenTarget.review(.turn).label == "Review")
    }

    private func call(_ id: String, _ opened: OpenTarget?, isError: Bool = false) -> ThreadItem {
        .tool(id: id, name: "comet.open_file", summary: id, file: nil, edits: nil, result: ToolResult(output: "", isError: isError), kind: "other", label: id, opened: opened)
    }

    @Test func `a closed fold or group shows what its steps opened, once each, and an open one leaves it to the steps`() {
        let a = OpenTarget.file(FileReference(path: "a.ts", line: nil)), b = OpenTarget.review(.git, path: "b.ts")
        var session = TabSessionState()
        session.items = [
            call("t1", a), call("t2", nil), call("t3", a), call("t4", b), call("t5", .review(.turn), isError: true), call("t6", nil), call("t7", nil), call("t8", b), call("t9", nil),
        ]
        session.rows = [
            .fold(id: "fold", rows: [.group(id: "g1", steps: ["t1", "t2", "t3"], live: false, summary: ""), .item(id: "t4"), .item(id: "t5")], durationMs: nil, stopped: false),
            .group(id: "g2", steps: ["t6", "t7"], live: false, summary: ""),
            .group(id: "g3", steps: ["t8", "t9"], live: true, summary: ""),
        ]
        func targets() -> [String: [OpenTarget]] {
            Dictionary(uniqueKeysWithValues: session.lines.compactMap { line in if case .targets(let targets) = line.content { (line.id, targets) } else { nil } })
        }
        #expect(targets() == ["opened:fold": [a, b], "opened:g3": [b]])
        #expect(session.lines.map(\.id) == ["fold", "opened:fold", "g2", "g3", "opened:g3"])
        session.open = ["fold", "g3"]
        #expect(targets() == ["opened:g1": [a]])
        session.open = ["fold", "g1", "g3"]
        #expect(targets().isEmpty)
    }

    @Test(arguments: [
        ("web/src/a.ts", "web/src/a.ts"),
        ("/Users/me/repo/web/src/a.ts", "web/src/a.ts"),
        ("src/a.ts", "web/src/a.ts"),
        ("a.ts", "a.ts"),
        ("b/a.ts", nil),
        ("eb/src/a.ts", nil),
    ] as [(String, String?)])
    func `a review finds the file an agent named by its path from the repo, the project or the disk`(path: String, found: String?) {
        let files = ["web/src/a.ts", "a.ts"].map { ReviewFile(patchFile: PatchFile(oldPath: $0, newPath: $0)) }
        #expect(files.named(path)?.path == found)
    }
}
