import Foundation
import Testing
@testable import CometKit

@MainActor
struct FileReadTests {
    private let desk = "/Users/me/code/desk"
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")

    private func decode(_ json: String) throws -> IncomingMessage {
        try JSONDecoder().decode(IncomingMessage.self, from: Data(json.utf8))
    }

    private func store() -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: []))
        return store
    }

    private func sent(_ store: CometStore) throws -> [String: String] {
        let last = try #require(store.sentForTesting?.last)
        return try #require(JSONSerialization.jsonObject(with: Data(last.utf8)) as? [String: String])
    }

    // Answers the search with the file, and the read with `view`.
    private func answer(_ store: CometStore, _ view: String) throws {
        let find = try sent(store)
        #expect(find["type"] == "file.find")
        store.handleIncoming(try decode(#"{"type": "file.found", "project": "\#(desk)", "path": "a.ts", "file": "\#(desk)/src/a.ts", "reqId": "\#(try #require(find["reqId"]))"}"#))
        let read = try sent(store)
        #expect(read["type"] == "file.read")
        #expect(read["path"] == "\(desk)/src/a.ts")
        store.handleIncoming(try decode(#"{"type": "file", "project": "\#(desk)", "path": "\#(desk)/src/a.ts", "file": \#(view), "reqId": "\#(try #require(read["reqId"]))"}"#))
    }

    @Test(arguments: [
        (#"{"path": "/a.ts", "text": "one\ntwo"}"#, FileContent.text("one\ntwo", truncated: false)),
        (#"{"path": "/a.ts", "text": "one\n", "truncated": true}"#, .text("one\n", truncated: true)),
        (#"{"path": "/a.ts", "text": ""}"#, .text("", truncated: false)),
        (#"{"path": "/a.png", "image": true, "stamp": "1", "mediaType": "image/png", "data": "iVBORw=="}"#, .image(ImageAttachment(mediaType: "image/png", data: "iVBORw=="))),
        (#"{"path": "/a.png", "image": true, "stamp": "1", "truncated": true}"#, .imageTooLarge),
        (#"{"path": "/a.bin", "binary": true}"#, .binary),
        (#"{"path": "/a.ts", "missing": true}"#, .missing),
    ])
    func `a tapped file is found, then read`(view: String, content: FileContent) throws {
        let store = store()
        #expect(store.file(project: desk, path: "a.ts") == nil)
        store.loadFile(project: desk, path: "a.ts")
        #expect(store.file(project: desk, path: "a.ts")?.phase == .loading)
        try answer(store, view)
        let read = try #require(store.file(project: desk, path: "a.ts"))
        #expect(read.phase == .loaded(content, stamp: read.stamp))
        #expect(read.file == "\(desk)/src/a.ts")
    }

    @Test func `a file read again stays on screen, and an image that did not change is not sent again`() throws {
        let store = store()
        store.loadFile(project: desk, path: "a.ts")
        try answer(store, #"{"path": "/a.png", "image": true, "stamp": "7", "mediaType": "image/png", "data": "iVBORw=="}"#)
        let shown = store.file(project: desk, path: "a.ts")?.phase
        store.loadFile(project: desk, path: "a.ts")
        #expect(store.file(project: desk, path: "a.ts")?.phase == shown)
        let find = try sent(store)
        store.handleIncoming(.fileFound(file: "\(desk)/src/a.ts", reqId: find["reqId"]))
        #expect(try sent(store)["stamp"] == "7")
        store.handleIncoming(try decode(#"{"type": "file", "project": "\#(desk)", "path": "a", "file": {"path": "/a.png", "image": true, "stamp": "7", "unchanged": true}, "reqId": "\#(try #require(try sent(store)["reqId"]))"}"#))
        #expect(store.file(project: desk, path: "a.ts")?.phase == shown)
    }

    @Test func `an image read again after a failure comes whole, since the phone no longer holds it`() throws {
        let store = store(), image = #"{"path": "/a.png", "image": true, "stamp": "7", "mediaType": "image/png", "data": "iVBORw=="}"#
        store.loadFile(project: desk, path: "a.ts")
        try answer(store, image)
        let shown = store.file(project: desk, path: "a.ts")?.phase
        store.loadFile(project: desk, path: "a.ts")
        store.handleIncoming(.error(message: "The search timed out.", detail: nil, reqId: try sent(store)["reqId"]))
        #expect(store.file(project: desk, path: "a.ts")?.phase == .failed("The search timed out."))
        store.loadFile(project: desk, path: "a.ts")
        store.handleIncoming(.fileFound(file: "\(desk)/src/a.ts", reqId: try sent(store)["reqId"]))
        #expect(try sent(store)["stamp"] == nil)
        store.handleIncoming(try decode(#"{"type": "file", "project": "\#(desk)", "path": "a", "file": \#(image), "reqId": "\#(try #require(try sent(store)["reqId"]))"}"#))
        #expect(store.file(project: desk, path: "a.ts")?.phase == shown)
    }

    @Test func `a refused read says why, with no toast, and an answer to an older request changes nothing`() throws {
        let store = store()
        store.loadFile(project: desk, path: "a.ts")
        let first = try sent(store)["reqId"]
        store.loadFile(project: desk, path: "a.ts")
        let count = store.sentForTesting?.count
        store.handleIncoming(.fileFound(file: "/late.ts", reqId: first))
        #expect(store.sentForTesting?.count == count)
        store.handleIncoming(.error(message: "The folder is gone.", detail: nil, reqId: try sent(store)["reqId"]))
        #expect(store.file(project: desk, path: "a.ts")?.phase == .failed("The folder is gone."))
        #expect(store.notice == nil)

        store.loadFile(project: desk, path: "a.ts")
        try answer(store, #"{"path": "/a.ts", "text": "one"}"#)
        store.connectionState = .disconnected(mac, reason: "Gone")
        for path in ["a.ts", "b.ts"] { store.loadFile(project: desk, path: path) }
        #expect(store.file(project: desk, path: "a.ts")?.phase == .loaded(.text("one", truncated: false), stamp: nil), "a file on screen stays when the connection drops")
        #expect(store.file(project: desk, path: "b.ts")?.phase == .failed(CometStore.unreachable))
    }

    @Test func `the store keeps only the last files read`() {
        let store = store()
        for n in 0...CometStore.keptFiles { store.loadFile(project: desk, path: "\(n).ts") }
        #expect(store.file(project: desk, path: "0.ts") == nil)
        #expect(store.file(project: desk, path: "1.ts") != nil)
    }

    @Test func `a file splits into its lines, with no empty one after the last break, and a very long line is cut`() {
        func lines(_ text: String) -> [String] { SourceText(text, path: "a.txt").lines }
        #expect(lines("one\n\ntwo\n") == ["one", "", "two"])
        #expect(lines("one\r\ntwo") == ["one", "two"])
        #expect(lines("") == [])
        let long = String(repeating: "x", count: SourceText.maxLineLength)
        #expect(lines(long + "x") == [long + "…"])
        #expect(SourceText("let a\nfunc go", path: "a.swift").longest == 7)
        #expect(SourceText("let a\n\n", path: "a.swift").spans?.map(\.count) == [1, 0])
        #expect(SourceText("let a", path: "a.txt").spans == nil)
    }

    @Test func `tabs are spaces up to the next stop, and a line is as wide as its cells`() {
        func read(_ text: String) -> SourceText { SourceText(text, path: "a.go") }
        #expect(read("\tif x\t{").lines == ["    if x    {"])
        #expect(read("a\tb\nabcd\te\n\t").lines == ["a   b", "abcd    e", "    "])
        #expect(read("世\t界").lines == ["世  界"], "a wide character takes two cells up to the stop")
        #expect(["\t\tx", "世界", "ｆｕ", "한글", "🎉!", "❤️", "👨‍👩‍👧", "é", "“…”"].map { read($0).longest } == [9, 4, 4, 4, 3, 2, 2, 1, 3])
        let source = read("\tfunc a() {}\n\treturn 世 // x")
        #expect(source.spans?.enumerated().map { index, spans in SyntaxSpan.pieces(of: source.lines[index], spans).first { $0.role == .keyword }?.text } == ["func", "return"])
    }

    @Test func `a file and a review open over the thread, and the review on its scope`() {
        let store = store()
        var nav = Navigation<String>()
        nav.open("t1")
        nav.show(.file(FileReference(path: "a.ts", line: 3)), tabId: "t1", on: store)
        #expect(nav.path == [.thread("t1"), .file(tabId: "t1", FileReference(path: "a.ts", line: 3))])
        #expect(nav.over.count == 1)
        nav.back()
        nav.show(.review(.turn), tabId: "t1", on: store)
        #expect(nav.path == [.thread("t1"), .review(tabId: "t1", scope: .turn)])
        #expect(store.reviewScope(for: "t1", default: .git) == .turn)
    }
}
