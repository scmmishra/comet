import Foundation
import Testing
@testable import CometKit

struct SyntaxTests {
    // Each coloured piece of the code as "role:text", line by line.
    private func pieces(_ language: String, _ code: String) throws -> [[String]] {
        let lines = code.components(separatedBy: "\n")
        let spans = try #require(Highlighter(language: language)).spans(of: lines)
        #expect(spans.count == lines.count)
        return zip(lines, spans).map { line, spans in
            SyntaxSpan.pieces(of: line, spans).compactMap { piece in piece.role.map { "\($0):\(piece.text)" } }
        }
    }

    @Test func `Swift`() throws {
        #expect(try pieces("swift", """
        import Foundation // a `let` here is no keyword
        @MainActor final class Store<Item>: ObservableObject {
            let limit = 1_000, ratio = 0.5, range = 0..<5
            func load(from url: URL) async throws -> [Item] {
                print("Loaded \\"it\\"", #"raw " here"#, .default)
            /* outer /* inner */ still */ return []
        """) == [
            ["keyword:import", "type:Foundation", "comment:// a `let` here is no keyword"],
            ["attribute:@MainActor", "keyword:final", "keyword:class", "type:Store", "type:Item", "type:ObservableObject"],
            ["keyword:let", "number:1_000", "number:0.5", "number:0", "number:5"],
            ["keyword:func", "function:load", "type:URL", "keyword:async", "keyword:throws", "type:Item"],
            ["function:print", "string:\"Loaded \\\"it\\\"\"", "string:#\"raw \" here\"#"],
            ["comment:/* outer /* inner */ still */", "keyword:return"],
        ])
        #expect(try pieces("swift", "let a = \"\"\"\n  let b\n  \"\"\" + c") == [["keyword:let", "string:\"\"\""], ["string:  let b"], ["string:  \"\"\""]])
    }

    @Test func `TypeScript`() throws {
        #expect(try pieces("tsx", """
        export const total = async (id: string): Promise<number> => {
          const url = `/api/${id}
            /items`; return fetch(url, { method: 'GET' }).then((r) => r.json())
          /* a block
             that ends */ if (total > 0xff) throw new Error("no")
        """) == [
            ["keyword:export", "keyword:const", "keyword:async", "type:string", "type:Promise", "type:number"],
            ["keyword:const", "string:`/api/${id}"],
            ["string:    /items`", "keyword:return", "function:fetch", "string:'GET'", "function:then", "function:json"],
            ["comment:/* a block"],
            ["comment:     that ends */", "keyword:if", "number:0xff", "keyword:throw", "keyword:new", "type:Error", "string:\"no\""],
        ])
    }

    @Test func `Rust, with lifetimes, characters, raw strings and macros`() throws {
        #expect(try pieces("rs", """
        #[derive(Debug)]
        pub fn name<'a>(text: &'a str) -> Option<&'a str> {
            let c = 'x'; let quote = '\\''; let raw = r#"a "b" c"#;
            println!("{}", c as u32); // done
        """) == [
            ["attribute:#[derive(Debug)]"],
            ["keyword:pub", "keyword:fn", "function:name", "type:str", "type:Option", "type:str"],
            ["keyword:let", "string:'x'", "keyword:let", "string:'\\''", "keyword:let", "string:r#\"a \"b\" c\"#"],
            ["function:println!", "string:\"{}\"", "keyword:as", "type:u32", "comment:// done"],
        ])
    }

    @Test func `Go, Java, Kotlin, C and C#`() throws {
        #expect(try pieces("go", "func main() { x := []string{`a`}; fmt.Println(x, nil) }") == [["keyword:func", "function:main", "type:string", "string:`a`", "function:Println", "keyword:nil"]])
        #expect(try pieces("java", "@Override public int size() { return 1L; }") == [["attribute:@Override", "keyword:public", "type:int", "function:size", "keyword:return", "number:1L"]])
        #expect(try pieces("kt", "val s = \"\"\"a\nb\"\"\"; fun f() = null") == [["keyword:val", "string:\"\"\"a"], ["string:b\"\"\"", "keyword:fun", "function:f", "keyword:null"]])
        #expect(try pieces("c", "#include <stdio.h>\nstatic int n = sizeof(char) * 2.5e-3f;") == [["attribute:#include <stdio.h>"], ["keyword:static", "type:int", "keyword:sizeof", "type:char", "number:2.5e-3f"]])
        #expect(try pieces("csharp", "var a = await Get<User>(1);") == [["keyword:var", "keyword:await", "type:Get", "type:User", "number:1"]])
    }

    @Test func `Python and Ruby`() throws {
        #expect(try pieces("python", """
        @app.route("/")
        def index(self) -> str:
            \"\"\"Docs with a def
            in them.\"\"\"
            return f"hi {self.name}" if None else 'x'  # why
        """) == [
            ["attribute:@app.route", "string:\"/\""],
            ["keyword:def", "function:index", "keyword:self", "type:str"],
            ["string:    \"\"\"Docs with a def".replacingOccurrences(of: "    ", with: "")],
            ["string:    in them.\"\"\""],
            ["keyword:return", "string:f\"hi {self.name}\"", "keyword:if", "keyword:None", "keyword:else", "string:'x'", "comment:# why"],
        ])
        #expect(try pieces("rb", "class User < ApplicationRecord # model\n  def name = @first || nil") == [
            ["keyword:class", "type:User", "type:ApplicationRecord", "comment:# model"], ["keyword:def", "function:name", "property:@first", "keyword:nil"],
        ])
    }

    @Test func `shell`() throws {
        #expect(try pieces("bash", "for f in $FILES; do echo \"${f}#1\" a#b; done # all") == [
            ["keyword:for", "keyword:in", "property:$FILES", "keyword:do", "string:\"${f}#1\"", "keyword:done", "comment:# all"],
        ])
        #expect(try pieces("sh", "test $# -eq 0 && exit 1") == [["property:$#", "number:0", "keyword:exit", "number:1"]])
    }

    @Test func `JSON, YAML and TOML name their keys`() throws {
        #expect(try pieces("json", #"{"name": "web", "ok": true, "n": [-1.5, null]}"#) == [["property:\"name\"", "string:\"web\"", "property:\"ok\"", "keyword:true", "property:\"n\"", "number:1.5", "keyword:null"]])
        #expect(try pieces("yml", "on:\n  - name: Run it # now\n    run: \"bun test\"\n    retries: 3\n    if: true\n    url: http://x.dev") == [
            ["property:on"], ["property:name", "comment:# now"], ["property:run", "string:\"bun test\""], ["property:retries", "number:3"], ["property:if", "keyword:true"], ["property:url"],
        ])
        #expect(try pieces("yaml", "run: sed \"s/a/b/\"\non: [push, \"x: y\"]") == [["property:run"], ["property:on", "string:\"x: y\""]])
        #expect(try pieces("toml", "[package]\nname = \"comet\"\nedition = 2024") == [["type:[package]"], ["property:name", "string:\"comet\""], ["property:edition", "number:2024"]])
    }

    @Test func `HTML, with its script and style, and CSS`() throws {
        #expect(try pieces("html", """
        <!-- a
        note --><div class="row" hidden>const text</div>
        <script>const a = 1</script>
        <style>
        .row { color: #fff; margin: 0 4px }
        </style>
        """) == [
            ["comment:<!-- a"],
            ["comment:note -->", "keyword:div", "property:class", "string:\"row\"", "property:hidden", "keyword:div"],
            ["keyword:script", "keyword:const", "number:1", "keyword:script"],
            ["keyword:style"],
            ["property:color", "number:#fff", "property:margin", "number:0", "number:4px"],
            ["keyword:style"],
        ])
        #expect(try pieces("css", "@media (max-width: 10em) { a:hover { width: calc(1px + 2%) } } /* x */") == [
            ["attribute:@media", "property:max-width", "number:10em", "property:width", "function:calc", "number:1px", "number:2%", "comment:/* x */"],
        ])
    }

    @Test func `SQL reads its keywords in any case`() throws {
        #expect(try pieces("sql", "SELECT count(*) from users where name = 'it''s' -- all") == [["keyword:SELECT", "function:count", "keyword:from", "keyword:where", "string:'it''s'", "comment:-- all"]])
    }

    @Test func `a language it does not know stays plain, and a file goes by its name`() {
        #expect(Highlighter(language: "brainfuck") == nil)
        #expect(Highlighter(language: nil) == nil)
        #expect(Highlighter(language: "TypeScript title=a.ts") != nil)
        for path in ["src/a.rs", "Dockerfile", "a/Makefile", "Gemfile", "x.test.TSX", ".zshrc"] { #expect(Highlighter(path: path) != nil, "\(path)") }
        for path in ["notes.txt", "LICENSE", "a.lock"] { #expect(Highlighter(path: path) == nil, "\(path)") }
    }

    @Test func `text outside ASCII stays whole, and a line too long to read stays plain`() throws {
        let highlighter = try #require(Highlighter(language: "swift"))
        let line = "let größe = \"日本 🎉\" // ü", spans = highlighter.spans(of: [line])[0]
        #expect(SyntaxSpan.pieces(of: line, spans).map(\.text).joined() == line)
        #expect(SyntaxSpan.pieces(of: line, spans).contains { $0.text == "\"日本 🎉\"" && $0.role == .string })
        #expect(highlighter.spans(of: ["let a = \"" + String(repeating: "x", count: Highlighter.maxLineLength) + "\"", "let b"]).map(\.count) == [0, 1])
    }

    // Every byte of any text is in one span at most, in order, whatever the text holds.
    @Test(arguments: ["swift", "ts", "rust", "python", "ruby", "bash", "json", "yaml", "toml", "html", "css", "sql", "go", "c", "php"])
    func `spans are in order and cover no byte twice, for any text`(language: String) throws {
        let highlighter = try #require(Highlighter(language: language))
        var random = SeededRandom(seed: 7)
        let parts = ["\"", "'", "`", "/*", "*/", "//", "#", "<!--", "-->", "<script>", "</script>", "<a ", ">", "\"\"\"", "r#\"", "\\", "$", "${", "@", "1.", "0x", "a", "let", " ", ":", "=", "[", "]", "é", "🎉", "\t", "-", "."]
        for _ in 0..<300 {
            let lines = (0..<4).map { _ in (0..<Int.random(in: 0...9, using: &random)).map { _ in parts.randomElement(using: &random)! }.joined() }
            for (line, spans) in zip(lines, highlighter.spans(of: lines)) {
                var end = 0
                for span in spans {
                    #expect(span.range.lowerBound >= end && !span.range.isEmpty, "\(language): \(lines)")
                    end = span.range.upperBound
                }
                #expect(end <= line.utf8.count, "\(language): \(lines)")
                #expect(SyntaxSpan.pieces(of: line, spans).map(\.text).joined() == line, "\(language): \(lines)")
            }
        }
    }

    @Test func `an edit has the colours of its file's language`() {
        let edits = [TextEditItem(before: "let a", after: "var a\nlet b")]
        #expect(LineDiff(edits: edits, path: "src/a.ts").spans?.map { $0.map(\.role) } == [[.keyword], [.keyword], [.keyword]])
        #expect(LineDiff(edits: edits, path: "notes.txt").spans == nil)
    }

    @Test func `a diff reads each side on its own, and a hunk may start inside a comment`() throws {
        let highlighter = try #require(Highlighter(path: "a.ts"))
        func roles(_ lines: [DiffLine]) -> [[SyntaxRole]] { highlighter.spans(of: lines).map { $0.map(\.role) } }
        #expect(roles([DiffLine(.del, "/* old"), DiffLine(.add, "const a = 1"), DiffLine(.del, "   gone */"), DiffLine(.same, "const b = 2")]) == [[.comment], [.keyword, .number], [.comment], [.keyword, .number]])
        #expect(roles([DiffLine(.same, " * for the user"), DiffLine(.add, " * if any"), DiffLine(.same, " */"), DiffLine(.same, "return")]) == [[.comment], [.comment], [.comment], [.keyword]])
    }
}

private struct SeededRandom: RandomNumberGenerator {
    private var state: UInt64

    init(seed: UInt64) { state = seed }

    // SplitMix64.
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}
