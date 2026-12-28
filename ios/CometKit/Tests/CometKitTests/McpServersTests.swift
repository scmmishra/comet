import Foundation
import Testing
@testable import CometKit

@MainActor
struct McpServersTests {
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")

    private func decode(_ json: String) throws -> IncomingMessage {
        try JSONDecoder().decode(IncomingMessage.self, from: Data(json.utf8))
    }

    private func connect(_ store: CometStore, features: Set<String> = [CometProtocol.requestDone]) {
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: features))
    }

    private let github = #"{"name": "github", "form": {"kind": "command", "command": "npx server-github", "env": "TOKEN=secret"}, "target": "npx server-github", "enabled": true, "status": "connected", "tools": [{"name": "search", "description": "Searches issues."}], "signedIn": false, "signingIn": false}"#

    private func linear(_ status: String = "needs-auth", signingIn: Bool = false, link: String? = nil) -> String {
        #"{"name": "linear", "form": {"kind": "url", "url": "https://mcp.linear.test", "headers": "X-Key: secret"}, "target": "https://mcp.linear.test", "enabled": true, "status": "\#(status)", "tools": [], "signedIn": false, "signingIn": \#(signingIn)\#(link.map { #", "signInLink": "\#($0)""# } ?? "")}"#
    }

    private func list(_ store: CometStore, _ servers: String...) throws {
        store.handleIncoming(try decode(#"{"type": "mcp.servers", "servers": [\#(servers.joined(separator: ","))]}"#))
    }

    private func store(features: Set<String> = [CometProtocol.requestDone]) throws -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        connect(store, features: features)
        try list(store, github, linear())
        store.sentForTesting = []
        return store
    }

    private func sent(_ store: CometStore) throws -> [NSDictionary] {
        try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? NSDictionary) }
    }

    private func answer(_ store: CometStore, _ type: String = "done", _ rest: String = "") throws {
        let reqId = try #require(store.mcpServers.jobs.first?.reqId)
        store.handleIncoming(try decode(#"{"type": "\#(type)", "reqId": "\#(reqId)"\#(rest)}"#))
    }

    @Test func `the list decodes both kinds of server, and says why when the core cannot read it`() throws {
        let store = try store()
        let servers = try #require(store.mcpServers.items)
        #expect(servers.map(\.name) == ["github", "linear"])
        #expect(servers[0].form == .command("npx server-github", env: "TOKEN=secret"))
        #expect(servers[0].tools == [McpTool(name: "search", description: "Searches issues.")])
        #expect(servers[1].form == .url("https://mcp.linear.test", headers: "X-Key: secret") && servers[1].status == .needsAuth)
        #expect(store.mcpServer("linear") == servers[1] && store.mcpServer("gone") == nil)
        store.handleIncoming(try decode(#"{"type": "mcp.servers", "servers": [], "problem": "mcp.json is not valid JSON."}"#))
        #expect(store.mcpServers.problem == "mcp.json is not valid JSON.")
        try list(store, #"{"name": "x", "form": {"kind": "url", "url": "https://x", "headers": ""}, "target": "https://x", "enabled": true, "status": "resting", "tools": [], "signedIn": false, "signingIn": false}"#)
        #expect(store.mcpServer("x")?.status == .unknown, "a status of a newer core")
    }

    @Test func `turning on and off, removing and starting run one at a time, each until its own answer`() throws {
        let store = try store()
        store.loadMcpServers()
        store.setMcpServer("github", enabled: false)
        store.removeMcpServer("linear")
        let first = try #require(store.mcpServers.jobs.first?.reqId)
        #expect(try sent(store) == [["type": "mcp.servers.get"], ["type": "mcp.server.enable", "name": "github", "enabled": false, "reqId": first]])
        #expect(store.mcpServers.jobs.first?.doing == "Turning github off…")
        try answer(store)

        store.sentForTesting = []
        store.removeMcpServer("linear")
        let second = try #require(store.mcpServers.jobs.first?.reqId)
        #expect(try sent(store) == [["type": "mcp.server.remove", "name": "linear", "reqId": second]])
        try answer(store, "error", #", "message": "Comet could not remove linear", "detail": "mcp.json is read-only.""#)
        #expect(!store.mcpServers.isBusy)
        #expect(store.mcpServers.failure == .init(message: "Comet could not remove linear", detail: "mcp.json is read-only."))
        #expect(store.notice == nil, "the page shows its own error")

        store.sentForTesting = []
        store.startMcpServer("github")
        #expect(try sent(store).first?["type"] as? String == "mcp.server.start" && store.mcpServers.failure == nil)
    }

    @Test func `a core that sends no done ends a change with its list`() throws {
        let store = try store(features: [])
        store.setMcpServer("github", enabled: false)
        try list(store, github, linear())
        #expect(!store.mcpServers.isBusy)
    }

    @Test func `a change with no connection fails at once, and the demo changes nothing`() throws {
        let store = try store()
        store.handleConnectionEvent(.reconnecting(reason: "gone"))
        store.sentForTesting = []
        store.setMcpServer("github", enabled: false)
        #expect(store.sentForTesting == [] && !store.mcpServers.isBusy)
        #expect(store.mcpServers.failure?.message == CometStore.unreachable)

        let demo = CometStore(credentials: InMemoryCredentialStore())
        demo.enableDemoMode()
        #expect(demo.mcpServer("github") != nil)
        demo.setMcpServer("github", enabled: false)
        #expect(!demo.mcpServers.isBusy && demo.mcpServers.failure == nil && demo.notice?.kind == .info)
    }

    @Test func `a server's secrets go with the connection, the pairing and the form`() throws {
        for drop in [ConnectionEvent.connecting(host: "mac"), .reconnecting(reason: "gone"), .disconnected(reason: "gone", revoked: false), .disconnected(reason: "removed", revoked: true)] {
            let store = try store()
            store.editMcpServer(try #require(store.mcpServer("github")))
            #expect(store.mcpDraft?.env == "TOKEN=secret")
            store.handleConnectionEvent(drop)
            #expect(store.mcpServers == ManagedList() && store.mcpDraft == nil)
        }
        let store = try store()
        store.editMcpServer(try #require(store.mcpServer("linear")))
        store.unpair()
        #expect(store.mcpServers == ManagedList() && store.mcpDraft == nil)
    }

    @Test func `the form keeps both kinds, and sends only the one picked`() throws {
        let store = try store()
        store.addMcpServer()
        #expect(store.mcpDraft?.previous == nil && store.mcpDraft?.isReady == false)
        store.mcpDraft?.name = "  gh "
        store.mcpDraft?.command = "npx server"
        store.mcpDraft?.env = "TOKEN=1\nOTHER=2"
        #expect(store.mcpDraft?.isReady == true)
        store.mcpDraft?.isURL = true
        #expect(store.mcpDraft?.isReady == false, "no URL yet")
        store.mcpDraft?.url = "https://gh.test"
        store.mcpDraft?.headers = "X-Key: 1"
        store.saveMcpServer()
        let reqId = try #require(store.mcpServers.jobs.first?.reqId)
        #expect(try sent(store) == [["type": "mcp.server.save", "name": "gh", "form": ["kind": "url", "url": "https://gh.test", "headers": "X-Key: 1"], "reqId": reqId]])
        store.saveMcpServer()
        #expect(try sent(store).count == 1, "it waits for its answer")
    }

    @Test func `a refused save keeps the form with its words, and a saved one closes it`() throws {
        let store = try store()
        store.editMcpServer(try #require(store.mcpServer("github")))
        #expect(store.mcpDraft?.previous == "github" && store.mcpDraft?.isURL == false)
        #expect(store.mcpFormFailure == nil)
        store.mcpDraft?.name = "linear"
        store.saveMcpServer()
        #expect(try sent(store).last?["previous"] as? String == "github")
        try answer(store, "mcp.server.saved", #", "error": "A server named \"linear\" exists already.""#)
        #expect(store.mcpDraft?.name == "linear" && store.mcpDraft?.env == "TOKEN=secret")
        #expect(store.mcpFormFailure == .init(message: "Comet could not save linear", detail: #"A server named "linear" exists already."#))

        store.mcpDraft?.name = "gh"
        store.saveMcpServer()
        #expect(store.mcpFormFailure == nil)
        // A core from before the request id on this answer.
        store.handleIncoming(try decode(#"{"type": "mcp.server.saved"}"#))
        #expect(store.mcpDraft == nil && !store.mcpServers.isBusy && store.mcpServers.failure == nil)
    }

    @Test func `a form opened after the user left the saving one stays open`() throws {
        let store = try store()
        store.editMcpServer(try #require(store.mcpServer("github")))
        store.saveMcpServer()
        store.mcpDraft = nil
        store.addMcpServer()
        try answer(store, "mcp.server.saved")
        #expect(store.mcpDraft != nil && !store.mcpServers.isBusy)
    }

    @Test func `a form that sent nothing is not saving while another change runs, and its own refusal is the one it shows`() throws {
        let store = try store()
        store.setMcpServer("github", enabled: false)
        store.addMcpServer()
        #expect(!store.isSavingMcpServer && store.mcpServers.isBusy)
        try answer(store, "error", #", "message": "Comet could not turn github off""#)
        #expect(store.mcpFormFailure == nil && store.mcpServers.failure != nil)
        store.mcpDraft?.name = "gh"
        store.mcpDraft?.command = "npx server"
        store.saveMcpServer()
        #expect(store.isSavingMcpServer)
        try answer(store, "mcp.server.saved", #", "error": "No.""#)
        #expect(!store.isSavingMcpServer && store.mcpFormFailure?.detail == "No.")
    }

    @Test func `an old core's no, which names no request, fails the change that runs but not a save`() throws {
        let no = #"{"type": "error", "message": "Comet could not remove linear", "detail": "mcp.json is read-only."}"#
        let store = try store()
        store.removeMcpServer("linear")
        let reqId = try #require(store.mcpServers.jobs.first?.reqId)
        store.handleIncoming(try decode(no))
        store.handleIncoming(.done(reqId: reqId))
        #expect(!store.mcpServers.isBusy && store.mcpServers.failure == .init(message: "Comet could not remove linear", detail: "mcp.json is read-only."))
        #expect(store.notice?.message == "Comet could not remove linear", "it may be someone else's")

        store.editMcpServer(try #require(store.mcpServer("github")))
        store.saveMcpServer()
        store.handleIncoming(try decode(no))
        #expect(store.isSavingMcpServer && store.mcpFormFailure == nil)
        try answer(store, "mcp.server.saved")
        #expect(store.mcpDraft == nil)

        let newer = try self.store(features: [CometProtocol.requestDone, CometProtocol.settingsReplies])
        newer.removeMcpServer("linear")
        newer.handleIncoming(try decode(no))
        #expect(newer.mcpServers.isBusy, "this core names the request it refuses")
    }

    // MARK: - Sign-in

    private let link = "https://linear.test/authorize?state=abc"

    @Test func `a sign-in asks with the app's link, and opens the page once the core sends it`() throws {
        let store = try store()
        store.signInMcpServer("linear")
        #expect(try sent(store) == [["type": "mcp.server.signIn", "name": "linear", "redirectUri": "comet://oauth/callback"]])
        store.signInMcpServer("github")
        #expect(try sent(store).count == 1, "one sign-in at a time")
        // A list sent before the core took the sign-in shows the server idle.
        try list(store, linear())
        #expect(store.mcpSignIn?.name == "linear" && store.mcpSignIn?.link == nil)
        try list(store, linear(signingIn: true))
        #expect(store.mcpSignIn?.link == nil)
        try list(store, linear(signingIn: true, link: link))
        #expect(store.mcpSignIn?.link == URL(string: link))

        store.sentForTesting = []
        store.finishMcpSignIn("linear", callback: try #require(URL(string: "comet://oauth/callback?code=c%2B1&state=abc")))
        #expect(try sent(store) == [["type": "mcp.server.signInComplete", "name": "linear", "state": "abc", "code": "c+1"]])
        #expect(store.mcpSignIn?.link == nil, "the page does not open again")
        try list(store, linear(signingIn: true, link: link))
        #expect(store.mcpSignIn?.link == nil)
        try list(store, linear("connected"))
        #expect(store.mcpSignIn == nil)
    }

    @Test func `a closed page cancels, and a lost connection or a removed server ends the sign-in`() throws {
        let store = try store()
        store.signInMcpServer("linear")
        try list(store, linear(signingIn: true, link: link))
        store.sentForTesting = []
        store.cancelMcpSignIn("linear")
        #expect(try sent(store).map { $0["type"] as? String } == ["mcp.server.cancel"])
        #expect(store.mcpSignIn == nil)
        store.cancelMcpSignIn("linear")

        store.signInMcpServer("linear")
        try list(store, github)
        #expect(store.mcpSignIn == nil)
        store.signInMcpServer("github")
        store.handleConnectionEvent(.reconnecting(reason: "gone"))
        #expect(store.mcpSignIn == nil)
        store.sentForTesting = []
        store.finishMcpSignIn("github", callback: try #require(URL(string: "comet://oauth/callback?code=c&state=abc")))
        #expect(store.sentForTesting == [], "an answer to a sign-in that ended")
    }

    @Test func `an error from the sign-in page goes to the core, and any other link cancels`() throws {
        let store = try store()
        func finish(_ callback: String) throws -> [NSDictionary] {
            store.signInMcpServer("linear")
            try list(store, linear(signingIn: true, link: link))
            store.sentForTesting = []
            store.finishMcpSignIn("linear", callback: try #require(URL(string: callback)))
            defer { store.cancelMcpSignIn("linear") }
            return try sent(store)
        }
        #expect(try finish("comet://oauth/callback?error=access_denied&error_description=You+said+no&state=abc") == [["type": "mcp.server.signInComplete", "name": "linear", "state": "abc", "error": "You said no"]])
        for other in ["comet://pair?host=evil.test&port=7420&code=abc", "comet://oauth/callback?code=c", "comet://oauth/elsewhere?code=c&state=abc", "https://oauth/callback?code=c&state=abc"] {
            #expect(try finish(other).map { $0["type"] as? String } == ["mcp.server.cancel"], "\(other)")
        }
        #expect(store.connectionState.isConnected, "a page cannot start a pairing")
    }

    @Test func `the core's link opens only as a web page`() throws {
        let store = try store()
        store.signInMcpServer("linear")
        try list(store, linear(signingIn: true, link: "file:///etc/passwd"))
        #expect(store.mcpSignIn?.link == nil)
    }

    @Test func `the pairing link is no sign-in answer, and the sign-in answer is no pairing link`() throws {
        #expect(throws: (any Error).self) { try DeviceCrypto.parsePairingURI("comet://oauth/callback?code=ABCD1234&state=x&host=mac&port=7420") }
        #expect(McpSignInAnswer(callback: try #require(URL(string: "comet://pair?code=ABCD1234&state=x&host=mac&port=7420"))) == nil)
    }
}
