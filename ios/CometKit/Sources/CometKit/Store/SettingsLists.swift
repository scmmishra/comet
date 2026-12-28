import Foundation

// The lists Settings changes, and the one path each change takes. It ends with the `done` or the `error` that carries its
// request id.
extension CometStore {
    typealias List<Item: Sendable & Equatable> = ReferenceWritableKeyPath<CometStore, ManagedList<Item>>

    @discardableResult
    func change<Item>(_ list: List<Item>, _ name: String, doing: String, queues: Bool = false, _ message: @escaping (_ reqId: String) throws -> String) -> String? {
        guard !isDemoChange, let reqId = self[keyPath: list].start(name, doing: doing, queues: queues) else { return nil }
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
        self[keyPath: list].take(items, problem: problem, endsJobs: !coreFeatures.contains(CometProtocol.requestDone))
    }

    // False for the answer to a request no list made.
    func settleList(reqId: String, message: String? = nil, detail: String? = nil) -> Bool {
        let failure = message.map { ManagedListFailure(message: $0, detail: detail) }
        return mcpServers.settle(reqId: reqId, failure: failure) || skillLibrary.settle(reqId: reqId, failure: failure) || pluginLibrary.settle(reqId: reqId, failure: failure)
            || settleCommands(reqId: reqId, failure: failure)
    }

    // A core without `settings-replies` refuses a skill or an MCP change with an error that names no request, and sends
    // `done` after it. A save of the MCP form has an answer of its own on every core.
    func failSettingsChanges(message: String, detail: String?) {
        guard !coreFeatures.contains(CometProtocol.settingsReplies) else { return }
        for reqId in (skillLibrary.jobs.map(\.reqId) + mcpServers.jobs.map(\.reqId)) where reqId != mcpDraft?.saveId {
            _ = settleList(reqId: reqId, message: message, detail: detail)
        }
    }

    // What the last connection sent and asked. A server's environment and headers hold secrets, so they never outlive
    // the connection that brought them, and neither does a form that shows them.
    func clearSettingsLists() {
        mcpServers.clear()
        skillLibrary.clear()
        pluginLibrary.clear()
        mcpDraft = nil
        mcpSignIn = nil
    }
}
