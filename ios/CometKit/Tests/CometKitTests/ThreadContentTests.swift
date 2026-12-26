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

        let horizontal = try #require(MermaidXYChart.parse("""
        xychart-beta horizontal
            x-axis ["Long Label, One", "Long Label Two"]
            bar "Latency" [120, 85]
        """))
        #expect(horizontal.sanitizedSource.contains("xychart-beta horizontal"))
        #expect(horizontal.sanitizedSource.contains("x-axis [c0, c1]"))
        #expect(horizontal.sanitizedSource.contains("bar [120, 85]"))
        #expect(horizontal.xCategories == ["Long Label, One", "Long Label Two"])
        #expect(horizontal.series == [MermaidXYChart.Series(kind: .bar, name: "Latency")])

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

    @Test func `an image with no alt text still shows`() {
        #expect(MarkdownBlocks.parse("![](shots/home.png)") == [.image(alt: "", source: "shots/home.png")])
        #expect(MarkdownBlocks.parse("One\r\n\r\n![](a.png)\r\n") == [.paragraph(AttributedString("One")), .image(alt: "", source: "a.png")])
        #expect(MarkdownBlocks.parse("An open ` here ![](a.png)").contains(.image(alt: "", source: "a.png")))
        #expect(MarkdownBlocks.parse("```\ncode `\n```\n![](a.png)") == [.code(language: nil, text: "code `"), .image(alt: "", source: "a.png")])
        #expect(MarkdownBlocks.parse("\\[![](a.png)").contains(.image(alt: "", source: "a.png")))
    }

    @Test(arguments: [
        ("`![](a.png)`", "![](a.png)"),
        ("`` `![](a.png)` ``", "`![](a.png)`"),
        ("`a\n![](a.png)`", "a ![](a.png)"),
        ("[`![](a.png)`](https://example.com)", "![](a.png)"),
        ("\\![](a.png)", "!"),
        ("!\\[\\](a.png)", "![](a.png)"),
        ("![](a b.png)", "![](a b.png)"),
        ("See [x ![](badge.png)](https://example.com)", "See x "),
        ("`[![](badge.png)](https://example.com)`", "[![](badge.png)](https://example.com)"),
    ])
    func `text that is not an image stays text`(markdown: String, shown: String) {
        let blocks = MarkdownBlocks.parse(markdown)
        guard blocks.count == 1, case .paragraph(let text) = blocks[0] else { Issue.record("one paragraph, got \(blocks)"); return }
        #expect(String(text.characters) == shown)
    }

    @Test(arguments: [
        "```\n![](a.png)\n```",
        "~~~\n![](a.png)\n~~~",
        "  ````\n  ![](a.png)\n  ````",
        "    ![](a.png)",
    ])
    func `a code block keeps an image's source`(markdown: String) {
        #expect(MarkdownBlocks.parse(markdown) == [.code(language: nil, text: "![](a.png)")])
    }

    @Test func `a stray backtick in one list item does not hide an image in the next`() {
        guard case .list(let items) = MarkdownBlocks.parse("- Press the ` key\n- ![](shot.png) then `Enter`").first else { Issue.record("a list"); return }
        #expect(items.map { String($0.text.characters) } == ["Press the ` key", "then Enter"])
        #expect(items.map(\.images) == [[], [MarkdownImageRef(alt: "", source: "shot.png")]])
    }

    @Test func `a code block in a list item keeps an image's source`() {
        let blocks = MarkdownBlocks.parse("- ```swift\n  ![](a.png)\n  ```")
        guard blocks.count == 1, case .list(let items) = blocks[0] else { Issue.record("one list, got \(blocks)"); return }
        #expect(items.flatMap(\.images).isEmpty)
        #expect(items.map { String($0.text.characters).trimmingCharacters(in: .newlines) } == ["![](a.png)"])
    }

    @Test func `a code block's language keeps no sentinel`() {
        #expect(MarkdownBlocks.parse("~~~![](a.png)\ncode\n~~~") == [.code(language: "![](a.png)", text: "code")])
    }

    @Test func `an escaped backslash does not escape the image after it`() {
        #expect(MarkdownBlocks.parse(#"\\![](a.png)"#) == [.paragraph(AttributedString(#"\"#)), .image(alt: "", source: "a.png")])
        #expect(!MarkdownBlocks.parse(#"\![](a.png)"#).contains(.image(alt: "", source: "a.png")))
    }

    @Test func `only a matching fence closes a code block`() {
        #expect(MarkdownBlocks.parse("````\n```\n~~~~\n![](a.png)\n````\n\n![](b.png)") == [
            .code(language: nil, text: "```\n~~~~\n![](a.png)"),
            .image(alt: "", source: "b.png"),
        ])
    }

    @Test(arguments: [
        ("[![](badge.png)](https://example.com)", "https://example.com", ["https://example.com"]),
        ("Build [![](badge.png)](https://example.com) passes", "Build https://example.com passes", ["https://example.com"]),
        ("[![CI](badge.png)](https://example.com)", "CI", ["https://example.com"]),
        ("[![](badge.png) CI](https://example.com)", " CI", ["https://example.com"]),
        (
            "[![](a.png)](https://a.example) [![](b.png)](https://b.example)",
            "https://a.example https://b.example",
            ["https://a.example", "https://b.example"]
        ),
    ])
    func `a linked badge stays a link in its paragraph`(markdown: String, shown: String, links: [String]) {
        let blocks = MarkdownBlocks.parse(markdown)
        guard blocks.count == 1, case .paragraph(let text) = blocks[0] else { Issue.record("one paragraph, got \(blocks)"); return }
        #expect(String(text.characters) == shown)
        #expect(linked(text).map(\.url) == links)
    }

    @Test func `a linked badge with no alt text stays a link in lists, tables, headings and quotes`() {
        let badge = "[![](badge.png)](https://example.com)"
        let expected = [Linked(text: "https://example.com", url: "https://example.com")]

        guard case .list(let items) = MarkdownBlocks.parse("- \(badge)\n- ![x](a.png) \(badge)").first else { Issue.record("a list"); return }
        #expect(items.map { linked($0.text) } == [expected, expected])
        #expect(items.map { String($0.text.characters) } == ["https://example.com", "https://example.com"])
        #expect(items.map(\.images) == [[], [MarkdownImageRef(alt: "x", source: "a.png")]])

        let table = MarkdownBlocks.parse("| \(badge) | B |\n| --- | --- |\n| one | \(badge) |")
        guard table.count == 1, case .table(let header, let rows) = table[0] else { Issue.record("one table, got \(table)"); return }
        #expect(header.map { String($0.characters) } == ["https://example.com", "B"])
        #expect(linked(header[0]) == expected)
        #expect(rows.map { $0.map { String($0.characters) } } == [["one", "https://example.com"]])
        #expect(linked(rows[0][1]) == expected)

        guard case .heading(_, let heading) = MarkdownBlocks.parse("# \(badge)").first else { Issue.record("a heading"); return }
        #expect(linked(heading) == expected)
        guard case .quote(let quote) = MarkdownBlocks.parse("> \(badge)").first else { Issue.record("a quote"); return }
        #expect(linked(quote) == expected)
    }

    private struct Linked: Equatable {
        let text: String
        let url: String
    }

    private func linked(_ text: AttributedString) -> [Linked] {
        text.runs[\.link].compactMap { link, range in
            link.map { Linked(text: String(text[range].characters), url: $0.absoluteString) }
        }
    }

    @Test func `a list item holds its images beside its text`() {
        let blocks = MarkdownBlocks.parse("""
        - Home ![home](a.png) screen
        - ![](b.png)
        - One

          ![x](c.png)

          two
        - plain

        1. First ![n](d.png)
        """)
        guard blocks.count == 2, case .list(let bullets) = blocks[0], case .list(let numbers) = blocks[1] else {
            Issue.record("two lists, got \(blocks)")
            return
        }
        #expect(bullets.map { String($0.text.characters) } == ["Home screen", "", "One\ntwo", "plain"])
        #expect(bullets.map(\.images) == [
            [MarkdownImageRef(alt: "home", source: "a.png")],
            [MarkdownImageRef(alt: "", source: "b.png")],
            [MarkdownImageRef(alt: "x", source: "c.png")],
            [],
        ])
        #expect(numbers.map(\.ordinal) == [1])
        #expect(numbers.map { String($0.text.characters) } == ["First"])
        #expect(numbers.map(\.images) == [[MarkdownImageRef(alt: "n", source: "d.png")]])

        guard case .list(let linked) = MarkdownBlocks.parse("- [![CI](b.svg)](https://ci.example)").first else { Issue.record("a list"); return }
        #expect(linked[0].images.isEmpty)
        #expect(String(linked[0].text.characters) == "CI")
    }

    @Test func `headings and quotes split around their images`() {
        #expect(MarkdownBlocks.parse("## Home ![](a.png) screen") == [
            .heading(level: 2, AttributedString("Home")),
            .image(alt: "", source: "a.png"),
            .heading(level: 2, AttributedString("screen")),
        ])
        #expect(MarkdownBlocks.parse("# ![logo](a.png)") == [.image(alt: "logo", source: "a.png")])
        #expect(MarkdownBlocks.parse("> Before\n>\n> ![](a.png)\n>\n> after") == [
            .quote(AttributedString("Before")),
            .image(alt: "", source: "a.png"),
            .quote(AttributedString("after")),
        ])
        #expect(MarkdownBlocks.parse("> ![shot](a.png)") == [.image(alt: "shot", source: "a.png")])
    }

    @Test func `a table's images follow it in reading order`() throws {
        let blocks = MarkdownBlocks.parse("""
        | ![logo](h.png) | After |
        | --- | --- |
        | ![before](a.png) | ![](b.png) |
        | text | ![c](c.png) |
        """)
        guard case .table(let header, let rows) = try #require(blocks.first) else { Issue.record("a table comes first"); return }
        #expect(header.map { String($0.characters) } == ["logo", "After"])
        #expect(rows.map { $0.map { String($0.characters) } } == [["before", ""], ["text", "c"]])
        #expect(Array(blocks.dropFirst()) == [
            .image(alt: "logo", source: "h.png"),
            .image(alt: "before", source: "a.png"),
            .image(alt: "", source: "b.png"),
            .image(alt: "c", source: "c.png"),
        ])
    }
}
