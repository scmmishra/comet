import Foundation
import Testing
@testable import CometKit

struct ThreadContentTests {
    @Test func `a reply splits into paragraphs, lists, code and tables`() throws {
        let reply = """
        The tests pass. Build the app with `xcodebuild`:

        ```bash
        xcodebuild -scheme Comet \\
          -destination 'platform=iOS'
        ```

        Three places set the theme:

        - `CometTheme.swift` holds the palette.
        - `RootView.swift` reads the setting.
          1. nested one

        | File | Lines |
        | --- | --- |
        | CometTheme.swift | 72 |
        | RootView.swift | 84 |

        ## Next
        """
        let blocks = MarkdownBlocks.parse(reply)
        #expect(blocks.count == 6)
        guard case .paragraph(let first) = blocks[0] else { Issue.record("a paragraph comes first"); return }
        #expect(String(first.characters) == "The tests pass. Build the app with xcodebuild:")
        #expect(first.runs.contains { $0.inlinePresentationIntent == .code })
        #expect(blocks[1] == .code(language: "bash", text: "xcodebuild -scheme Comet \\\n  -destination 'platform=iOS'"))
        guard case .list(let items) = blocks[3] else { Issue.record("a list follows"); return }
        #expect(items.map { String($0.text.characters) } == ["CometTheme.swift holds the palette.", "RootView.swift reads the setting.", "nested one"])
        #expect(items.map(\.depth) == [0, 0, 1])
        #expect(items.map(\.ordinal) == [nil, nil, 1])
        guard case .table(let header, let rows) = blocks[4] else { Issue.record("a table follows"); return }
        #expect(header.map { String($0.characters) } == ["File", "Lines"])
        #expect(rows.map { $0.map { String($0.characters) } } == [["CometTheme.swift", "72"], ["RootView.swift", "84"]])
        guard case .heading(2, let heading) = blocks[5] else { Issue.record("a heading ends it"); return }
        #expect(String(heading.characters) == "Next")
    }

    @Test func `a fence still streaming is code to the end`() {
        #expect(MarkdownBlocks.parse("Run:\n\n```sh\nbun test") == [.paragraph(AttributedString("Run:")), .code(language: "sh", text: "bun test")])
    }

    @Test func `an edit keeps shared lines and marks the rest`() {
        let diff = LineDiff(edits: [TextEditItem(before: "a\nb\nc", after: "a\nx\nc"), TextEditItem(before: "", after: "new")])
        #expect(diff.lines == [DiffLine(.same, "a"), DiffLine(.del, "b"), DiffLine(.add, "x"), DiffLine(.same, "c"), DiffLine(.add, "new")])
        #expect((diff.additions, diff.deletions) == (2, 1))
    }

    @Test func `a long edit is not matched line by line`() {
        let before = (0...LineDiff.maxMatchedLines).map(String.init).joined(separator: "\n")
        let diff = LineDiff(edits: [TextEditItem(before: before, after: before)])
        #expect(diff.deletions == LineDiff.maxMatchedLines + 1)
        #expect(diff.additions == LineDiff.maxMatchedLines + 1)
    }

    @MainActor
    @Test func `an edit's diff is made again only when its edits change`() {
        let diffs = LineDiffs()
        let first = [TextEditItem(before: "a", after: "b")]
        #expect(diffs.diff(id: "e1", edits: first).lines == [DiffLine(.del, "a"), DiffLine(.add, "b")])
        #expect(diffs.diff(id: "e1", edits: first) == diffs.diff(id: "e1", edits: first))
        #expect(diffs.diff(id: "e1", edits: [TextEditItem(before: "a", after: "a")]).lines == [DiffLine(.same, "a")], "a tool that edits on runs again")
    }
}
