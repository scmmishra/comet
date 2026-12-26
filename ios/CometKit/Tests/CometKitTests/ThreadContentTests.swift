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

    @Test func `an error links bare http urls and keeps surrounding punctuation and markdown literal`() {
        let check = "https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn"
        let message = "Google asks you to verify your Google account. Verify it, then send again.\n\(check)"
        let linked = BareLinks.attributed(message)
        #expect(String(linked.characters) == message)
        let urls = linked.runs.compactMap { run in
            run.link.map { (String(linked[run.range].characters), $0.absoluteString) }
        }
        #expect(urls.map(\.0) == [check])
        #expect(urls.map(\.1) == [check])

        let punctuated = "See https://example.com/a. Or (http://example.com/b), <https://example.com/c>, or https://en.wikipedia.org/wiki/Rust_(language)."
        let punctLinked = BareLinks.attributed(punctuated)
        let punctUrls = punctLinked.runs.compactMap { run in
            run.link == nil ? nil : String(punctLinked[run.range].characters)
        }
        #expect(punctUrls == [
            "https://example.com/a",
            "http://example.com/b",
            "https://example.com/c",
            "https://en.wikipedia.org/wiki/Rust_(language)",
        ])

        let literal = "Error 429 in main.rs: *bold* `code` [text](https://example.com)"
        let literalLinked = BareLinks.attributed(literal)
        #expect(String(literalLinked.characters) == literal)
        let literalUrls = literalLinked.runs.compactMap { run in
            run.link == nil ? nil : String(literalLinked[run.range].characters)
        }
        #expect(literalUrls == ["https://example.com"])
    }

    @Test func `parses named xychart series and quoted categories without touching other diagrams`() throws {
        let chart = try #require(MermaidXYChart.parse("""
        xychart-beta
            x-axis ["W1", "W2", "W3", "W4"]
            y-axis "Seconds"
            bar "Core" [42, 38, 31, 29]
            line "iOS" [12, 14, 11, 10]
        """))
        #expect(chart.series == [
            MermaidXYChart.Series(kind: .bar, name: "Core"),
            MermaidXYChart.Series(kind: .line, name: "iOS"),
        ])
        #expect(chart.xCategories == ["W1", "W2", "W3", "W4"])
        #expect(chart.sanitizedSource.contains("bar [42, 38, 31, 29]"))
        #expect(chart.sanitizedSource.contains("line [12, 14, 11, 10]"))
        #expect(chart.sanitizedSource.contains("x-axis [c0, c1, c2, c3]"))

        let single = try #require(MermaidXYChart.parse("""
        xychart
            x-axis ["Jan, 2026", "Feb 2026"]
            bar "Revenue" [10, 20]
            line [5, 15]
        """))
        #expect(single.xCategories == ["Jan, 2026", "Feb 2026"])
        #expect(single.series == [
            MermaidXYChart.Series(kind: .bar, name: "Revenue"),
            MermaidXYChart.Series(kind: .line, name: nil),
        ])

        #expect(MermaidXYChart.parse("flowchart LR\n    A --> B") == nil)
        #expect(MermaidXYChart.parse("sequenceDiagram\n    Alice->>Bob: Hi") == nil)
    }

    @Test func `markdown extracts image blocks standalone and inline`() {
        let blocks = MarkdownBlocks.parse("""
        Before ![shot](shots/home.png) after

        ![abs](/tmp/a.png)

        ![remote](https://example.com/pic.png)
        """)
        #expect(blocks.contains(.image(alt: "shot", source: "shots/home.png")))
        #expect(blocks.contains(.image(alt: "abs", source: "/tmp/a.png")))
        #expect(blocks.contains(.image(alt: "remote", source: "https://example.com/pic.png")))
        #expect(blocks.contains { if case .paragraph(let t) = $0 { String(t.characters).contains("Before") } else { false } })
        #expect(blocks.contains { if case .paragraph(let t) = $0 { String(t.characters).contains("after") } else { false } })

        let linked = MarkdownBlocks.parse("[![CI](https://ci.example/badge.svg)](https://ci.example/run)")
        #expect(linked.count == 1)
        if case .paragraph(let text) = linked[0] {
            #expect(text.runs.contains { $0.link?.absoluteString == "https://ci.example/run" })
        } else {
            Issue.record("linked image should remain inline in a paragraph")
        }

        let styledAlt = MarkdownBlocks.parse("![a *b* c](shots/alt.png)")
        #expect(styledAlt == [.image(alt: "a b c", source: "shots/alt.png")])
    }
}
