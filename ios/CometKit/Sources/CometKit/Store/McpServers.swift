import Foundation

// A server as the form edits it. It holds secrets, so it lives in memory only.
public struct McpServerDraft: Sendable, Equatable, Identifiable {
    public let id = UUID()
    // The server it changes. Nil for a new one.
    public let previous: String?
    public var name = ""
    public var isURL = false
    public var command = ""
    public var env = ""
    public var url = ""
    public var headers = ""
    // The save this form sent last.
    var saveId: String?

    init(_ server: McpServerListing? = nil) {
        previous = server?.name
        name = server?.name ?? ""
        switch server?.form {
        case .command(let command, let env): (self.command, self.env) = (command, env)
        case .url(let url, let headers): (isURL, self.url, self.headers) = (true, url, headers)
        case nil: break
        }
    }

    var form: McpServerForm { isURL ? .url(url, headers: headers) : .command(command, env: env) }

    public var isReady: Bool {
        [name, isURL ? url : command].allSatisfy { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }
}

// A sign-in this phone runs. The core sends the page's link once it has one, and the server's list says when it is over.
public struct McpSignIn: Sendable, Equatable {
    public let name: String
    public internal(set) var link: URL?
    // A list sent before the core took the sign-in shows the server idle. Only after one that shows it signing in does
    // an idle one mean the sign-in ended.
    var seen = false
    var answered = false
}

extension CometStore {
    public func mcpServer(_ name: String) -> McpServerListing? {
        mcpServers.items?.first { $0.name == name }
    }

    // The core also starts each server at a URL, to show whether it works.
    public func loadMcpServers() {
        guard !demoMode else { return }
        sendOutbound { try OutboundMessage.mcpServersGet() }
    }

    public func setMcpServer(_ name: String, enabled: Bool) {
        change(\.mcpServers, name, doing: "Turning \(name) \(enabled ? "on" : "off")…") { try OutboundMessage.mcpServerEnable(name, enabled: enabled, reqId: $0) }
    }

    public func removeMcpServer(_ name: String) {
        change(\.mcpServers, name, doing: "Removing \(name)…") { try OutboundMessage.mcpServerRemove(name, reqId: $0) }
    }

    public func startMcpServer(_ name: String) {
        change(\.mcpServers, name, doing: "Starting \(name)…") { try OutboundMessage.mcpServerStart(name, reqId: $0) }
    }

    public func signOutMcpServer(_ name: String) {
        change(\.mcpServers, name, doing: "Signing out of \(name)…") { try OutboundMessage.mcpServerSignOut(name, reqId: $0) }
    }

    func takeMcpServers(_ servers: [McpServerListing], problem: String?) {
        take(\.mcpServers, servers, problem: problem)
        guard let running = mcpSignIn else { return }
        guard let server = servers.first(where: { $0.name == running.name }), server.signingIn || !running.seen else {
            mcpSignIn = nil
            return
        }
        guard server.signingIn else { return }
        mcpSignIn?.seen = true
        if !running.answered, let link = server.signInLink.flatMap(URL.init(string:)), ["https", "http"].contains(link.scheme?.lowercased()) {
            mcpSignIn?.link = link
        }
    }

    // MARK: - Add and Edit

    public func addMcpServer() {
        mcpDraft = McpServerDraft()
    }

    public func editMcpServer(_ server: McpServerListing) {
        mcpDraft = McpServerDraft(server)
    }

    public func saveMcpServer() {
        guard let draft = mcpDraft, draft.isReady else { return }
        let name = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let reqId = change(\.mcpServers, name, doing: "Saving \(name)…") {
            try OutboundMessage.mcpServerSave(previous: draft.previous, name: name, form: draft.form, reqId: $0)
        }
        if let reqId { mcpDraft?.saveId = reqId } else if demoMode { mcpDraft = nil }
    }

    public var isSavingMcpServer: Bool { mcpServers.runs(mcpDraft?.saveId) }

    // Why the core did not take what the form holds.
    public var mcpFormFailure: ManagedListFailure? { mcpServers.failure(of: mcpDraft?.saveId) }

    // The form closes only when the core took it. A core from before the answer's request id has one save open at a time.
    func mcpServerSaved(error: String?, reqId: String?) {
        guard let job = mcpServers.jobs.first else { return }
        let saved = reqId ?? job.reqId
        guard settleList(reqId: saved, message: error.map { _ in "Comet could not save \(job.name)" }, detail: error) else { return }
        if error == nil, mcpDraft?.saveId == saved { mcpDraft = nil }
    }

    // MARK: - Sign-in

    public func signInMcpServer(_ name: String) {
        guard !isDemoChange, mcpSignIn == nil, !mcpServers.isBusy else { return }
        if ask({ try OutboundMessage.mcpServerSignIn(name) }) { mcpSignIn = McpSignIn(name: name) }
    }

    public func cancelMcpSignIn(_ name: String) {
        if mcpSignIn?.name == name { mcpSignIn = nil }
        ask { try OutboundMessage.mcpServerCancel(name) }
    }

    // What the sign-in page ended with. No link means the user closed it. The core checks that the answer is to its own
    // sign-in, by the state.
    public func finishMcpSignIn(_ name: String, callback: URL?) {
        guard mcpSignIn?.name == name else { return }
        guard let answer = callback.flatMap(McpSignInAnswer.init(callback:)) else { return cancelMcpSignIn(name) }
        mcpSignIn?.link = nil
        mcpSignIn?.answered = true
        ask { try OutboundMessage.mcpServerSignInComplete(name, answer) }
    }
}
