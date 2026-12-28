import Foundation
import Testing
@testable import CometKit

// Replays the cases of `protocol/spec/thread`, whose format `core/test/spec/thread-spec.test.ts` describes. It reads
// what the views draw from, and acts as they do.
@MainActor
struct ThreadSpecTests {
    typealias JSON = [String: Any]

    private nonisolated static let folder = URL(filePath: #filePath).appending(path: "../../../../../protocol/spec/thread").standardized
    nonisolated static let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path))?.filter { $0.hasSuffix(".json") }.sorted() ?? []

    @Test func `there are cases to replay`() {
        #expect(!Self.names.isEmpty)
    }

    @Test(arguments: names)
    func `the phone offers and sends what the spec says`(name: String) throws {
        let spec = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: Self.folder.appending(path: name))) as? JSON)
        let store = try open(spec)
        for step in try #require(spec["steps"] as? [JSON]) {
            if let expected = step["offers"] as? [String: [String]] {
                #expect(offers(store).mapValues { $0.sorted() } == expected.mapValues { $0.sorted() })
            } else if let event = step["gets"] as? JSON {
                try get(store, ["type": "session.event", "tabId": "t", "event": event])
            } else {
                store.sentForTesting = []
                let id = try #require(step["on"] as? String), action = try #require(step["do"] as? String)
                try act(store, on: #require(store.session(for: "t").items.first { $0.id == id }), action, with: step["with"] as? [[[String: String]]] ?? [])
                #expect(try sent(store) as NSArray == #require(step["sends"] as? [JSON]) as NSArray, "\(action) on \(id)")
            }
        }
    }

    private func open(_ spec: JSON) throws -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(
            mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"),
            coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.threadLoad, CometProtocol.threadPages]
        ))
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "t", title: "Spec", project: "/code/x", agent: .claude)], active: "t"))
        store.handleIncoming(.agents([AgentInfo(id: .claude, name: "Claude Code", state: "ready", models: [], features: spec["features"] as? [String] ?? [])]))
        store.handleIncoming(.threadSession(tabId: "t", sessionId: "s", agent: nil))
        try get(store, ["type": "session.history", "tabId": "t", "items": #require(spec["items"]), "rows": #require(spec["rows"])])
        let status = try #require(spec["status"] as? JSON)
        try get(store, ["type": "session.event", "tabId": "t", "event": status.merging(["kind": "status"]) { $1 }])
        return store
    }

    private func get(_ store: CometStore, _ message: JSON) throws {
        store.handleIncoming(try JSONDecoder().decode(IncomingMessage.self, from: JSONSerialization.data(withJSONObject: message)))
    }

    private func offers(_ store: CometStore) -> [String: [String]] {
        let session = store.session(for: "t")
        var all: [String: [String]] = [:]
        for line in store.sessions.lines("t") {
            guard case .item(let item) = line.content else { continue }
            switch item {
            case .user(let id, _, _, _, _, _, _):
                let actions = store.messageActions(tabId: "t", messageId: id)
                all[id] = (actions?.fork == true ? ["fork"] : []) + (actions?.rewind == .ready ? ["rewind"] : [])
            case .changes(let id, let files):
                all[id] = !files.isEmpty && id == session.reviewableChanges ? ["review"] : []
            case .visual(let id, _, let parts):
                all[id] = parts.flatMap { part -> [String] in if case .actions(let options) = part { options } else { [] } }
            default:
                break
            }
        }
        if let request = session.pendingPermission, let item = session.items.first(where: { PermissionRequest(waiting: $0)?.requestId == request.requestId }) {
            all[item.id] = ["allow", "decline", "cancel"] + (request.allowSession ? ["allow-session"] : [])
        }
        if let question = session.askedQuestion { all[question.id] = ["answer", "skip"] }
        return all.filter { !$0.value.isEmpty }
    }

    private func act(_ store: CometStore, on item: ThreadItem, _ action: String, with inputs: [[[String: String]]]) throws {
        switch (item, action) {
        case (.user(let id, _, _, _, _, _, _), "fork"):
            store.forkThread(tabId: "t", from: id)
        case (.user(let id, _, _, _, _, _, _), "rewind"):
            store.rewindThread(tabId: "t", to: id, restoreFiles: false)
        case (.changes, "review"):
            store.requestReview(tabId: "t", scope: .turn)
        case (.visual, let option):
            store.sendMessage(tabId: "t", text: option)
        case (.permission(_, let request, _, _, _, _, _, _), let answer):
            try store.answerPermission(tabId: "t", requestId: request, answer: #require(PermissionAnswer(rawValue: answer)))
        case (.question(_, let request, _, _), "skip"):
            store.answerQuestion(tabId: "t", requestId: request, answers: nil)
        case (.question(_, let request, let questions, _), "answer"):
            for inputs in inputs {
                var draft = store.questionDraft(for: request)
                let question = questions[draft.index]
                for input in inputs {
                    if let label = input["pick"] { draft.pick(question, label) } else { try draft.setCustomText(#require(input["type"]), for: question) }
                }
                let next = draft.advance(questions)
                store.setQuestionDraft(draft, for: request)
                if case .answers(let answers) = next { store.answerQuestion(tabId: "t", requestId: request, answers: answers) }
            }
        default:
            Issue.record("\(action) is no action of \(item.id)")
        }
    }

    // The ids the phone makes up are its own.
    private func sent(_ store: CometStore) throws -> [JSON] {
        try (store.sentForTesting ?? []).map {
            try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? JSON).filter { !["reqId", "clientId"].contains($0.key) }
        }
    }
}
