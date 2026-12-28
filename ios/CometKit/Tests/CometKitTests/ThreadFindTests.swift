import Foundation
import Testing
@testable import CometKit

@MainActor
struct ThreadFindTests {
    private func user(_ id: String, _ text: String) -> ThreadItem { .user(id: id, text: text, images: [], at: nil, steered: nil, waiting: nil) }
    private func reply(_ id: String, _ text: String) -> ThreadItem { .text(id: id, text: text, done: true, at: nil, interrupted: nil) }
    private func tool(_ id: String, _ label: String, output: String = "") -> ThreadItem {
        .tool(id: id, name: "Tool", summary: "/code/\(label)", file: nil, edits: nil, result: ToolResult(output: output, isError: false), kind: "read", label: label)
    }

    private func edit(_ id: String, _ before: String, _ after: String) -> ThreadItem {
        .tool(id: id, name: "Edit", summary: "a.txt", file: "a.txt", edits: [TextEditItem(before: before, after: after)], result: ToolResult(output: "", isError: false), kind: "edit", label: "Edited a.txt")
    }
    private func changes(_ id: String, _ paths: [String]) -> ThreadItem {
        .changes(id: id, files: paths.map { ChangedFileSummary(path: $0, status: "modified", additions: 1, deletions: 0) })
    }
    private func lines(_ range: Range<Int>, _ word: String = "line") -> String { range.map { "\(word) \($0)" }.joined(separator: "\n") }

    private func session(_ items: [ThreadItem], rows: [ThreadRow]? = nil) -> TabSessionState {
        var session = TabSessionState()
        session.items = items
        session.rows = rows ?? items.map { .item(id: $0.id) }
        return session
    }

    private func found(_ query: String, _ items: [ThreadItem], rows: [ThreadRow]? = nil) -> [ThreadFind.Match] {
        var find = ThreadFind()
        return find.matches(of: query, in: session(items, rows: rows))
    }

    private func finder(_ items: [ThreadItem], rows: [ThreadRow]? = nil) -> (Sessions, ThreadFinder) {
        let sessions = Sessions()
        sessions["t"] = session(items, rows: rows)
        let finder = ThreadFinder(sessions: sessions)
        finder.open("t")
        return (sessions, finder)
    }

    @Test func `a reply is searched as it shows, not as its Markdown`() {
        let text = """
        The **nee**dle is [here](https://needle.dev).

        # A Needle

        - no
        - a needle

        | needle | b |
        | --- | --- |
        | c | needle needle |

        ```swift
        let needle = 1
        ```

        ```mermaid
        flowchart LR
            needle --> b
        ```

        ![needle](needle.png)
        """
        #expect(found("needle", [reply("a", text)]).map { $0.place + [$0.nth] } == [[0, 0], [1, 0], [2, 1, 0], [3, 0, 0, 0], [3, 1, 1, 0], [3, 1, 1, 1], [4, 0]])
    }

    @Test func `a file that inline code names is found by the label it shows`() {
        let items: [ThreadItem] = [reply("a", "See `lib/util.ts:42` in lib."), .visual(id: "v", title: nil, parts: [.markdown("`lib/util.ts`")])]
        #expect(found("lib", items).map { [$0.item, "\($0.nth)"] } == [["a", "0"]])
        #expect(found("util", items).map(\.item) == ["a", "v"])
        #expect(found("L42", items).map(\.item) == ["a"])
    }

    @Test func `a bar that opens, or finds nothing, moves the thread nowhere`() async {
        let (_, finder) = finder([user("a", "needle")])
        #expect(finder.shown == nil)
        finder.query = "thread"
        await finder.settle()
        #expect(finder.shown == nil)
        finder.query = "needle"
        await finder.settle()
        let shown = finder.shown
        #expect(shown != nil)
        finder.step(forward: true)
        #expect(finder.shown != shown, "a step to the same match scrolls back to it")
        finder.close()
        finder.open("t")
        #expect(finder.shown == nil)
    }

    @Test(arguments: [
        ("pear", ["u"]), ("LYCHEE", ["self"]), ("quince", ["report"]), ("guava", ["notice"]), ("papaya", ["error"]), ("apples", ["thought"]), ("orange", ["read"]),
        ("harvest", ["visual"]), ("raisin", ["visual"]), ("cafe", ["u"]), ("peel", ["read"]), ("why", ["thought"]), ("again", []), ("", []), ("  ", []),
        ("melon", ["edit"]), ("grape", ["changes"]), ("make plum", ["command"]), ("$ make", ["command"]), ("running", []), ("no output", []),
    ])
    func `every item that shows words is searched, a step by its label and its detail`(query: String, items: [String]) {
        let all: [ThreadItem] = [
            user("u", "Eat the pear at the café"),
            .selfStarted(id: "self", text: "A command\nended: lychee", at: nil),
            .taskReport(id: "report", text: "The subagent “Pick quince” finished."),
            .notice(id: "notice", text: "The context lost its guava.", warning: true, stopsTurn: nil),
            .error(id: "error", message: "The papaya server said no."),
            .thinking(id: "thought", text: "Why not", kind: "thought", label: "Weighing apples"),
            tool("read", "Read orange.ts", output: "peel()"),
            tool("quiet", "Read b.ts"),
            .tool(id: "command", name: "Bash", summary: "make plum", file: nil, edits: nil, result: nil, kind: "command", label: "Ran a command"),
            edit("edit", "one", "one\nmelon"),
            changes("changes", ["src/grape.ts"]),
            .visual(id: "visual", title: "Harvest", parts: [.actions(["Again"]), .markdown("A **raisin** and a date.")]),
        ]
        #expect(found(query, all).map(\.item) == items)
    }

    @Test func `a match names every fold and group that hides it`() {
        let items = [user("u", "needle"), tool("t1", "Read needle.ts"), tool("t2", "Read b.ts"), reply("a", "A needle"), reply("end", "needle"), reply("new", "needle")]
        let rows: [ThreadRow] = [
            .item(id: "u"),
            .fold(id: "fold", rows: [.group(id: "group", steps: ["t1", "t2"], live: false, summary: "Read 2 files"), .item(id: "a"), .item(id: "older")], durationMs: nil, stopped: false),
            .item(id: "end"),
            .working(id: "working", since: nil),
        ]
        let matches = found("needle", items, rows: rows)
        #expect(matches.map(\.item) == ["u", "t1", "a", "end"], "an item with no row does not show, and a row whose item has not arrived holds nothing")
        #expect(matches.map(\.opens) == [[], ["fold", "group"], ["fold"], []])
    }

    @Test func `a match in a step names the step, and what holds back a long edit or a long list of files`() {
        let output = lines(0..<20, "needle")
        let items: [ThreadItem] = [
            .thinking(id: "thought", text: "First.\nA needle.", kind: "thought", label: "First."),
            tool("read", "Read needle.ts", output: output),
            edit("edit", "", lines(0..<16) + "\nneedle"),
            changes("changes", (0..<5).map { "file\($0).ts" } + ["needle.ts"]),
            changes("short", ["needle.ts"]),
        ]
        let rows: [ThreadRow] = [.fold(id: "fold", rows: [.item(id: "thought"), .item(id: "read"), .item(id: "edit")], durationMs: nil, stopped: false), .item(id: "changes"), .item(id: "short")]
        let matches = found("needle", items, rows: rows)
        #expect(matches.filter { $0.item == "read" }.count == 13, "the label, and the 12 lines of the output that show")
        let once = matches.filter { $0.item != "read" || $0.nth == 0 }
        #expect(once.map { "\($0.item) \($0.place)" } == ["thought [0]", "read []", "read [1]", "edit [16]", "changes [5]", "short [0]"])
        #expect(once.map(\.opens) == [["fold", "thought"], ["fold"], ["fold", "read"], ["fold", "edit", "more:edit"], ["changes"], []])
        #expect(found("needle 7", items).isEmpty, "a line the output box leaves out is not found")
        #expect(found("line 15", items).map(\.opens) == [["edit"]])
    }

    @Test func `the lines of an edit are searched as they show, each once, also as the query changes`() {
        var find = ThreadFind()
        let session = session([edit("edit", "same\nold needle", "same\nnew needle"), edit("empty", "", "")])
        #expect(find.matches(of: "none", in: session).isEmpty)
        #expect(find.matches(of: "same", in: session).map(\.place) == [[0]], "a line both sides hold shows once")
        #expect(find.matches(of: "needle", in: session).map(\.place) == [[1], [2]])
        #expect(find.matches(of: "none", in: session).isEmpty)
    }

    @Test func `a match in a step opens it, a new search puts it back as it was, and one the user closed stays closed`() async {
        let (sessions, finder) = finder([edit("edit", "", "melon"), tool("read", "Read a.ts", output: "peel"), edit("long", "", lines(0..<16) + "\nplum"), edit("own", "", "pear")])
        sessions.mutate("t") { $0.open["edit"] = false }
        func look(_ query: String) async -> [String: Bool]? {
            finder.query = query
            await finder.settle()
            return sessions["t"]?.open
        }
        #expect(await look("melon") == ["edit": true])
        #expect(await look("peel") == ["edit": false, "read": true])
        #expect(await look("plum") == ["edit": false, "long": true, "more:long": true])
        #expect(await look("pear") == ["edit": false, "own": true])
        sessions.mutate("t") { $0.open["own"] = false }
        #expect(await look("none") == ["edit": false, "own": false], "the user closed it while the search was at it")
        #expect(await look("peel") == ["edit": false, "own": false, "read": true])
        finder.close()
        await finder.settle()
        #expect(sessions["t"]?.open["read"] == true)
    }

    @Test func `a core that sends no rows has every item searched`() {
        var session = session([user("u", "needle"), reply("a", "needle")])
        session.rows = nil
        var find = ThreadFind()
        #expect(find.matches(of: "needle", in: session).map(\.item) == ["u", "a"])
    }

    @Test func `the ranges found are every place the words stand, and only those`() {
        var seed: UInt64 = 60
        func next(_ below: Int) -> Int {
            seed = seed &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            return Int(seed >> 33) % below
        }
        let letters = ["a", "A", "b", "é", "e", "ß", " ", "\n", "\r\n", "👩‍💻", "e\u{301}", "\u{301}", "İ"]
        for _ in 0..<2000 {
            let text = (0..<next(20)).map { _ in letters[next(letters.count)] }.joined()
            let query = (0..<(1 + next(3))).map { _ in letters[next(letters.count)] }.joined()
            let ranges = ThreadFind.ranges(of: query, in: text)
            var rest = text.startIndex
            for range in ranges {
                #expect(!range.isEmpty && range.lowerBound >= rest, "\(query.debugDescription) in \(text.debugDescription)")
                #expect(text[range].compare(query, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame)
                #expect(text[rest..<range.lowerBound].range(of: query, options: [.caseInsensitive, .diacriticInsensitive]) == nil)
                rest = range.upperBound
            }
        }
        #expect(ThreadFind.ranges(of: "aa", in: "aaaaa").count == 2)
    }

    @Test func `the bar starts at the newest match, steps around both ends, and shows each one`() async {
        let (_, finder) = finder([user("u", "needle"), reply("a", "needle and needle")])
        finder.query = "needle"
        await finder.settle()
        #expect(finder.at == 2)
        #expect(finder.current?.item == "a")
        #expect(finder.shows == 1)
        finder.step(forward: true)
        #expect(finder.at == 0)
        finder.step(forward: false)
        #expect(finder.at == 2)
        #expect(finder.shows == 3)
        finder.query = "nothing"
        await finder.settle()
        #expect(finder.at == nil)
        finder.step(forward: true)
        #expect(finder.at == nil)
        #expect(finder.shows == 3, "with no match the thread stays where it is")
    }

    @Test func `a match opens what hides it, and the next letters fold it again`() async {
        let rows: [ThreadRow] = [
            .fold(id: "fold", rows: [.group(id: "group", steps: ["t1", "t2"], live: false, summary: "Read 2 files")], durationMs: nil, stopped: false),
            .fold(id: "own", rows: [.item(id: "a")], durationMs: nil, stopped: false),
            .item(id: "end"),
        ]
        let (sessions, finder) = finder([tool("t1", "Read needle.ts"), tool("t2", "Read b.ts"), reply("a", "new"), reply("end", "Done")], rows: rows)
        sessions.mutate("t") { $0.open["own"] = true }
        finder.query = "ne"
        await finder.settle()
        #expect(sessions["t"]?.open == ["own": true])
        finder.query = "need"
        await finder.settle()
        #expect(sessions["t"]?.open == ["own": true, "fold": true, "group": true])
        #expect(sessions.lines("t").contains { $0.id == "t1" })
        finder.query = "done"
        await finder.settle()
        #expect(sessions["t"]?.open == ["own": true], "what the user opened stays open")
        finder.query = "need"
        await finder.settle()
        finder.close()
        await finder.settle()
        #expect(sessions["t"]?.open == ["own": true, "fold": true, "group": true], "the thread stays as it is read")
    }

    @Test func `the search keeps its match while older pages and new replies arrive`() async {
        let (sessions, finder) = finder([user("u", "needle"), reply("a", "needle and needle")])
        finder.query = "needle"
        await finder.settle()
        finder.step(forward: false)
        let was = finder.current
        sessions.mutate("t") {
            $0.items.insert(reply("old", "needle needle"), at: 0)
            $0.items.append(reply("new", "needle"))
            $0.rows = $0.items.map { .item(id: $0.id) }
        }
        finder.search()
        await finder.settle()
        #expect(finder.matches.count == 6)
        #expect(finder.at == 3)
        #expect(finder.current == was)
        #expect(finder.shows == 2, "the reader stays where they are")

        sessions.mutate("t") {
            $0.items = [reply("old", "needle needle")]
            $0.rows = [.item(id: "old")]
        }
        finder.search()
        await finder.settle()
        #expect(finder.at == 1, "a match that is gone gives way to the last one there is")
    }

    @Test func `a match that arrives after a search found none does not move the reader`() async {
        let (sessions, finder) = finder([user("u", "Go")])
        finder.query = "needle"
        await finder.settle()
        sessions.mutate("t") {
            $0.items.append(reply("a", "needle needle"))
            $0.rows?.append(.item(id: "a"))
        }
        finder.search()
        await finder.settle()
        #expect(finder.matches.count == 2)
        #expect(finder.at == nil)
        #expect(finder.shows == 0)
        finder.step(forward: true)
        #expect(finder.at == 1)
    }

    @Test func `the lines that hold a match mark it, and one mark is the current one`() async {
        let (_, finder) = finder([user("u", "needle"), reply("a", "No.\n\nA needle, a Needle")])
        finder.query = "needle"
        await finder.settle()
        func marked(_ item: String, _ place: ThreadFind.Place, _ text: String) -> [Bool] {
            var marks = finder.marks(item)
            marks.place = place
            return marks.ranges(in: text).map(\.current)
        }
        #expect(marked("u", [], "needle") == [false])
        #expect(marked("a", [1], "A needle, a Needle") == [false, true])
        #expect(finder.marks("fold") == FindMarks(), "a line that is not searched marks nothing, whatever it says")
        finder.close()
        await finder.settle()
        #expect(finder.marks("a") == FindMarks())
    }

    @Test func `only the text that holds the current match is the current one, as the search moves`() async {
        let (_, finder) = finder([changes("card", ["lib/a.ts", "src/lib/lib.ts", "b.ts"]), user("u", "lib")])
        func current() -> [Int] { (0..<3).filter { finder.marks("card").isCurrent(at: $0) } }
        #expect(current().isEmpty)
        finder.query = "lib"
        await finder.settle()
        #expect(current().isEmpty, "the search is at the message")
        var seen: [[Int]] = []
        for _ in 0..<3 {
            finder.step(forward: false)
            seen.append(current())
        }
        #expect(seen == [[1], [1], [0]])
        var inside = finder.marks("card")
        inside.place = [0]
        #expect(!inside.isCurrent(at: 0), "a place counts from the marks' own")
        finder.close()
        await finder.settle()
        #expect(current().isEmpty)
    }

    @Test func `letters typed while a search runs get the last answer`() async {
        let (sessions, finder) = finder([user("u", "needle"), reply("a", "new")])
        finder.query = "ne"
        #expect(finder.searching)
        finder.query = "need"
        sessions.mutate("t") {
            $0.items.append(reply("b", "need it"))
            $0.rows?.append(.item(id: "b"))
        }
        await finder.settle()
        #expect(!finder.searching)
        #expect(finder.matches.map(\.item) == ["u", "b"])
        #expect(finder.shows == 1)
    }

    @Test func `each thread has its own search, and opening the bar again keeps the words`() async {
        let (sessions, finder) = finder([user("u", "needle")])
        sessions["other"] = session([user("u", "needle")])
        finder.query = "needle"
        await finder.settle()
        finder.open("t")
        #expect(finder.query == "needle")
        #expect(finder.asks == 2)
        finder.open("other")
        await finder.settle()
        #expect(finder.tabId == "other")
        #expect(finder.query.isEmpty)
        #expect(finder.matches.isEmpty)
    }

    @Test func `the store forgets the search with the Mac`() {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.finder.open("t")
        store.unpair()
        #expect(store.finder.tabId == nil)
    }
}
