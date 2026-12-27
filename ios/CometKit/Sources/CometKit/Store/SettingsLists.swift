import Foundation

// The lists Settings changes, and the one path each change takes: it runs alone on its list, and ends with the `done`
// or the `error` that carries its request id.
extension CometStore {
    typealias List<Item: Sendable & Equatable> = ReferenceWritableKeyPath<CometStore, ManagedList<Item>>

    @discardableResult
    func change<Item>(_ list: List<Item>, _ name: String, doing: String, _ message: @escaping (_ reqId: String) throws -> String) -> String? {
        guard !isDemoChange, let reqId = self[keyPath: list].start(name, doing: doing) else { return nil }
        if !sendOutbound({ try message(reqId) }) {
            _ = self[keyPath: list].settle(reqId: reqId, failure: .init(message: Self.unreachable))
        }
        return reqId
    }

    // The demo has no core to change.
    var isDemoChange: Bool {
        if demoMode { inform("This is demo data, so nothing changed.") }
        return demoMode
    }

    func take<Item>(_ list: List<Item>, _ items: [Item], problem: String?) {
        self[keyPath: list].take(items, problem: problem, endsJob: !coreFeatures.contains(CometProtocol.requestDone))
    }

    // False for the answer to a request no list made.
    func settleList(reqId: String, message: String? = nil, detail: String? = nil) -> Bool {
        mcpServers.settle(reqId: reqId, failure: message.map { .init(message: $0, detail: detail) })
            || skillLibrary.settle(reqId: reqId, failure: message.map { .init(message: $0, detail: detail) })
    }

    // What the last connection sent and asked. A server's environment and headers hold secrets, so they never outlive
    // the connection that brought them, and neither does a form that shows them.
    func clearSettingsLists() {
        mcpServers.clear()
        skillLibrary.clear()
        mcpDraft = nil
        mcpSignIn = nil
    }
}
