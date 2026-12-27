import Foundation
import Testing
@testable import CometKit

@MainActor
struct AgentSettingsTests {
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")

    private func decode(_ json: String) throws -> IncomingMessage {
        try JSONDecoder().decode(IncomingMessage.self, from: Data(json.utf8))
    }

    private func store() throws -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: []))
        store.handleIncoming(try decode("""
        {"type": "agents", "agents": [
          {"id": "claude", "name": "Claude Code", "state": "ready", "features": [], "version": {"installed": "2.1.0", "latest": "2.2.0", "updateAvailable": true, "updatable": true}, "models": [
            {"value": "opus", "label": "Opus", "description": "", "efforts": ["low", "high", "max"], "fast": false, "permissionModes": ["default", "acceptEdits", "auto", "bypassPermissions"]},
            {"value": "sonnet", "label": "Sonnet", "description": "", "efforts": ["low", "high"], "fast": false, "permissionModes": ["default", "acceptEdits"]},
            {"value": "haiku", "label": "Haiku", "description": "", "efforts": [], "fast": false, "permissionModes": ["default", "auto"]}
          ]},
          {"id": "codex", "name": "Codex", "state": "missing", "problem": "Install Codex.", "features": ["install"], "models": []},
          {"id": "antigravity", "name": "Antigravity", "state": "signed-out", "problem": "Sign in to use it.", "features": ["install", "sign-in"], "models": []}
        ]}
        """))
        store.handleIncoming(.settings(CometSettings(threads: ThreadDefaults(agent: .claude, followUp: .steer), agents: [
            "claude": AgentDefaults(model: "opus", effort: "high", permissionMode: .auto),
            "codex": AgentDefaults(model: "default", effort: nil, permissionMode: .auto),
        ])))
        store.sentForTesting = []
        return store
    }

    private func changes(_ store: CometStore) throws -> [NSDictionary] {
        try (store.sentForTesting ?? []).map { try #require((try JSONSerialization.jsonObject(with: Data($0.utf8)) as? NSDictionary)?["change"] as? NSDictionary) }
    }

    private func set(_ store: CometStore, model: String, effort: String?, mode: PermissionMode) {
        store.settings?.agents["claude"] = AgentDefaults(model: model, effort: effort, permissionMode: mode)
    }

    @Test func `each default saves on its own, and a cleared effort goes as null`() throws {
        let store = try store()
        store.setDefaultAgent(.codex)
        store.setDefaultFollowUp(.queue)
        store.setDefaultEffort("max", of: .claude)
        store.setDefaultEffort(nil, of: .claude)
        store.setDefaultMode(.acceptEdits, of: .claude)
        #expect(try changes(store) == [
            ["threads": ["agent": "codex"]],
            ["threads": ["followUp": "queue"]],
            ["agent": ["id": "claude", "defaults": ["effort": "max"]]],
            ["agent": ["id": "claude", "defaults": ["effort": NSNull()]]],
            ["agent": ["id": "claude", "defaults": ["permissionMode": "acceptEdits"]]],
        ])
        #expect(store.settings?.threads.agent == .claude, "the core's settings are the ones that count")
    }

    @Test func `a new default model keeps an effort it takes, and clears one it does not`() throws {
        let store = try store()
        store.setDefaultModel("sonnet", of: .claude)
        set(store, model: "opus", effort: "max", mode: .auto)
        store.setDefaultModel("sonnet", of: .claude)
        set(store, model: "opus", effort: nil, mode: .auto)
        store.setDefaultModel("haiku", of: .claude)
        store.setDefaultModel("gone", of: .claude)
        #expect(try changes(store) == [
            ["agent": ["id": "claude", "defaults": ["model": "sonnet", "effort": "high"]]],
            ["agent": ["id": "claude", "defaults": ["model": "sonnet", "effort": NSNull()]]],
            ["agent": ["id": "claude", "defaults": ["model": "haiku", "effort": NSNull()]]],
        ])
    }

    @Test func `a mode the default model lacks shows as Supervised, and comes back with a model that has it`() throws {
        let store = try store()
        #expect(store.defaultChoice(of: .claude) == ModelChoice(agent: .claude, model: "opus", effort: "high", permissionMode: .auto))
        set(store, model: "sonnet", effort: "high", mode: .auto)
        #expect(store.defaultChoice(of: .claude)?.permissionMode == .default)
        set(store, model: "opus", effort: "high", mode: .auto)
        #expect(store.defaultChoice(of: .claude)?.permissionMode == .auto)
        #expect(store.defaultChoice(of: .codex) == nil, "an agent with no models has none to choose")
        #expect(store.defaultChoice(of: .antigravity) == nil, "the core sent no defaults for it")
    }

    @Test func `nothing is saved without a connection, and the user is told`() throws {
        let store = try store()
        store.handleConnectionEvent(.reconnecting(reason: "gone"))
        store.setDefaultAgent(.codex)
        #expect(store.sentForTesting == [])
        #expect(store.notice?.message == CometStore.unreachable)
    }

    @Test func `the demo keeps its settings on the phone`() throws {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.enableDemoMode()
        store.setDefaultAgent(.codex)
        store.setDefaultFollowUp(.queue)
        store.setDefaultEffort("low", of: .codex)
        store.setDefaultMode(.acceptEdits, of: .codex)
        #expect(store.settings?.threads == ThreadDefaults(agent: .codex, followUp: .queue))
        #expect(store.settings?.agents["codex"] == AgentDefaults(model: "gpt-5-codex", effort: "low", permissionMode: .acceptEdits))
        store.setDefaultEffort(nil, of: .codex)
        #expect(store.settings?.agents["codex"]?.effort == nil)
    }

    @Test func `the version line says what is installed and how to update it`() throws {
        let store = try store()
        func line(_ version: String) throws -> (String?, Bool)? {
            store.handleIncoming(try decode(#"{"type": "agent.patch", "id": "claude", "version": \#(version)}"#))
            return store.agent(.claude).map { ($0.versionLine, $0.canUpdate) }
        }
        #expect(store.agent(.claude)?.versionLine == "Claude Code 2.1.0. 2.2.0 is out.")
        #expect(store.agent(.claude)?.canUpdate == true)
        #expect(try line(#"{"installed": "2.1.0", "latest": "2.2.0", "updateAvailable": true, "updatable": false}"#)! == ("Claude Code 2.1.0. 2.2.0 is out. Update it the way you installed it.", false))
        #expect(try line(#"{"installed": "2.2.0", "latest": "2.2.0", "updateAvailable": false, "updatable": true}"#)! == ("Claude Code 2.2.0, the newest.", false))
        #expect(try line(#"{"installed": "2.2.0", "updateAvailable": false, "updatable": true}"#)! == ("Claude Code 2.2.0.", false))
        #expect(try line(#"{"updateAvailable": false, "updatable": false}"#)! == (nil, false))
        #expect(try line("null")! == (nil, false))
    }

    @Test func `an agent that is not ready says what to do, and offers only what the phone can do`() throws {
        let store = try store()
        func setup(_ id: AgentId, _ patch: String = "") throws -> AgentSetup? {
            store.handleIncoming(try decode(#"{"type": "agent.patch", "id": "\#(id.rawValue)"\#(patch)}"#))
            return store.agent(id)?.setup
        }
        #expect(try setup(.claude) == nil)
        #expect(try setup(.codex) == AgentSetup(hint: "Install Codex.", action: .install))
        #expect(try setup(.codex, #", "features": []"#) == AgentSetup(hint: "Install Codex.", action: nil), "an agent Comet cannot install")
        #expect(try setup(.codex, #", "state": "installing", "problem": null"#) == AgentSetup(hint: "Downloading and installing. This takes a minute or two.", action: .cancel))
        #expect(try setup(.antigravity) == AgentSetup(hint: "Sign in on your Mac.", problem: "Sign in to use it.", action: nil))
        #expect(try setup(.antigravity, #", "state": "signing-in""#) == AgentSetup(hint: "Finish signing in on your Mac.", action: nil))
        #expect(try setup(.antigravity, #", "state": "checking""#) == nil)
        #expect(try setup(.antigravity, #", "state": "updating""#) == nil)
    }

    @Test func `an install, a cancel and an update name their agent`() throws {
        let store = try store()
        store.installAgent(.codex)
        store.cancelAgent(.codex)
        store.updateAgent(.claude)
        let sent = try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: String]) }
        #expect(sent == [["type": "agent.install", "agent": "codex"], ["type": "agent.cancel", "agent": "codex"], ["type": "agent.update", "agent": "claude"]])
    }
}
