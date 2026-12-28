import Foundation
import Testing
@testable import CometKit

// The table of the Mac app's tests for `file_reference`, `file_label` and `linked_file` in `native/src/reply.rs`.
struct FileReferenceTests {
    private func at(_ path: String, _ line: Int? = nil) -> FileReference { FileReference(path: path, line: line) }

    @Test(arguments: [
        ("core/src/space.ts", "core/src/space.ts", nil),
        ("core/src/space.ts:37", "core/src/space.ts", 37),
        ("app/main.tsx:12:5", "app/main.tsx", 12),
        ("./README.md", "./README.md", nil),
        ("README.md:4", "README.md", 4),
        ("public/jquery-3.6.0.min.js", "public/jquery-3.6.0.min.js", nil),
        ("docker/Dockerfile.dev-arm64", "docker/Dockerfile.dev-arm64", nil),
        ("~/lib/libssl.so.1.1", "~/lib/libssl.so.1.1", nil),
        ("./lib/libssl.so.1.1", "./lib/libssl.so.1.1", nil),
        ("../lib/libssl.so.1.1", "../lib/libssl.so.1.1", nil),
        ("/usr/lib/libssl.so.1.1", "/usr/lib/libssl.so.1.1", nil),
    ] as [(String, String, Int?)])
    func `code that names a file is a file`(code: String, path: String, line: Int?) {
        #expect(FileReference(code: code) == at(path, line))
    }

    @Test(arguments: [
        "parseChanges", "git status --short", "a/b", "src/", "https://example.com/a.ts", "github.com/owner/repo", "v1.2.3/x", "src/…/x.ts", "README.md", "/api",
        "/api/v1/accounts", "~/code/comet", "src/my file.ts", "src/:12", "github.com/owner/repo/README.md", "dist/app-v1.2.3", "tools/node-v20.11", "~/.config",
        "src/**/*.{ts,tsx}", "lib/libssl.so.1.1", "",
    ])
    func `code that names no file is none`(code: String) {
        #expect(FileReference(code: code) == nil)
    }

    @Test(arguments: [
        ("src/foo.ts:12", "src/foo.ts", 12),
        ("/abs/src/foo.ts", "/abs/src/foo.ts", nil),
        ("src/foo.ts:12:5", "src/foo.ts", 12),
        ("src/foo.ts:12-20", "src/foo.ts", 12),
        ("src/foo.ts#L12", "src/foo.ts", 12),
        ("src/foo.ts#L12-L20", "src/foo.ts", 12),
        ("docs/a.md#the-end", "docs/a.md", nil),
        ("my%20notes/%C3%BC.md", "my notes/ü.md", nil),
        ("file:///abs/a%20b.ts#L3", "/abs/a b.ts", 3),
        ("file://localhost/abs/a.ts", "/abs/a.ts", nil),
        ("README.md", "README.md", nil),
        ("foo.ts:12", "foo.ts", 12),
        ("run.sh", "run.sh", nil),
        ("c#/main.cs", "c#/main.cs", nil),
        ("~/notes.md", "~/notes.md", nil),
        ("a/100%.ts", "a/100%.ts", nil),
        ("docs/my-notes.md", "docs/my-notes.md", nil),
        ("backups/db-20240501", "backups/db-20240501", nil),
        ("brand_logo.ai", "brand_logo.ai", nil),
    ] as [(String, String, Int?)])
    func `a link to a file opens it`(target: String, path: String, line: Int?) {
        #expect(FileReference(target: target) == at(path, line))
    }

    @Test(arguments: [
        "https://x.dev/a.ts:12", "http://localhost:3000", "mailto:a@b.dev", "a@b.dev", "tel:123", "localhost:3000", "example.com", "www.example.com", "example.com:80",
        "#intro", "", "//x.dev/a", "github.com/a/b", "vscode://file/a:1", "comet://open?dir=a", "data:text/plain,a", "src/", "file://", "my-site.dev/docs/a.md",
    ])
    func `another link opens no file`(target: String) {
        #expect(FileReference(target: target) == nil)
    }

    @Test func `a file is named by its name and line, and its link holds the path whole`() {
        #expect(at("core/src/space.ts", 37).label == "space.ts · L37")
        #expect(at("core/src/space.ts").label == "space.ts")
        for reference in [at("app/[id].tsx", 3), at("a/*b*.ts"), at("a/b&amp;c.ts"), at("a/b\\_c.ts"), at("a/100%25.ts"), at("a/b#1.ts"), at("notes/ü.md", 2), at("/abs/a.ts")] {
            #expect(FileReference(target: reference.url.absoluteString) == reference)
        }
    }

    @Test func `a relative path of a subagent in a worktree is in that worktree`() {
        #expect(OpenTarget.file(at("src/a.ts", 3)).inside("/wt") == .file(at("/wt/src/a.ts", 3)))
        #expect(OpenTarget.file(at("src/a.ts")).inside(nil) == .file(at("src/a.ts")))
        for path in ["~/a.ts", "/a.ts"] { #expect(OpenTarget.file(at(path)).inside("/wt") == .file(at(path))) }
        #expect(OpenTarget.review(.turn).inside("/wt") == .review(.turn))
    }

    private func links(_ text: AttributedString) -> [String: String] {
        Dictionary(uniqueKeysWithValues: text.runs.compactMap { run in run.link.map { (String(text[run.range].characters), $0.absoluteString) } })
    }

    @Test func `inline code that names a file is a link with the file's name, in text, lists and tables`() throws {
        let blocks = MarkdownBlocks.parse("""
        See `src/login.ts:12`, **`docs/a.md`** and `parse`, or [`src/kept.ts`](https://x.dev).

        - In `pkg/__init__.py`

        | File |
        | --- |
        | `x/a.ts` |

        ```
        `src/a.ts`
        ```
        """, linkingFiles: true)
        guard case .paragraph(let paragraph) = blocks[0], case .list(let items) = blocks[1], case .table(_, let rows) = blocks[2] else { Issue.record("other blocks"); return }
        #expect(String(paragraph.characters) == "See login.ts · L12, a.md and parse, or src/kept.ts.")
        #expect(links(paragraph) == ["login.ts · L12": "comet-file:src/login.ts:12", "a.md": "comet-file:docs/a.md", "src/kept.ts": "https://x.dev"])
        #expect(paragraph.runs.first { $0.link?.scheme == "comet-file" }?.inlinePresentationIntent?.contains(.code) == true)
        #expect(links(items[0].text) == ["__init__.py": "comet-file:pkg/__init__.py"])
        #expect(links(rows[0][0]) == ["a.ts": "comet-file:x/a.ts"])
        #expect(blocks[3] == .code(language: nil, text: "`src/a.ts`"))
    }

    @MainActor @Test func `only a reply links its files, so a plugin's text keeps its code as it is`() {
        let markdown = "Edit `config/app.yml`"
        guard case .paragraph(let plugin) = MarkdownBlocks.parse(markdown).first, case .paragraph(let reply) = ParsedMarkdown().blocks(id: "a", text: markdown).first else { Issue.record("no text"); return }
        #expect(String(plugin.characters) == "Edit config/app.yml")
        #expect(links(plugin).isEmpty)
        #expect(links(reply) == ["app.yml": "comet-file:config/app.yml"])
    }
}
