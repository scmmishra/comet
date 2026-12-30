import Foundation
import Testing
@testable import CometKit

struct SettingsMessagesTests {
    private func object(_ json: String) throws -> NSDictionary {
        try #require(JSONSerialization.jsonObject(with: Data(json.utf8)) as? NSDictionary)
    }

    private func decode(_ json: String) throws -> IncomingMessage {
        try JSONDecoder().decode(IncomingMessage.self, from: Data(json.utf8))
    }

    @Test func `the hello asks for done, and done names its request`() throws {
        let features = try #require(object(try OutboundMessage.hello())["features"] as? [String])
        #expect(Set(features) == ["history-on-request", "partial-layouts", "plan-mode", "request-done", "deflated-frames"])
        guard case .done(let reqId) = try decode(#"{"type": "done", "reqId": "skill-1"}"#) else { Issue.record("Expected done"); return }
        #expect(reqId == "skill-1")
    }

    @Test func `a settings change names only the fields it changes, and a cleared one goes as null`() throws {
        #expect(try object(OutboundMessage.settingsUpdate(.threads(agent: .codex))) == object(#"{"type": "settings.update", "change": {"threads": {"agent": "codex"}}}"#))
        #expect(try object(OutboundMessage.settingsUpdate(.threads(followUp: .queue))) == object(#"{"type": "settings.update", "change": {"threads": {"followUp": "queue"}}}"#))
        #expect(try object(OutboundMessage.settingsUpdate(.agent(.claude, model: "opus", effort: .clear))) == object("""
        {"type": "settings.update", "change": {"agent": {"id": "claude", "defaults": {"model": "opus", "effort": null}}}}
        """))
        #expect(try object(OutboundMessage.settingsUpdate(.agent(.codex, permissionMode: .auto))) == object("""
        {"type": "settings.update", "change": {"agent": {"id": "codex", "defaults": {"permissionMode": "auto"}}}}
        """))
        #expect(try object(OutboundMessage.settingsUpdate(.project("/code/web", name: .clear, color: .set("blue")))) == object("""
        {"type": "settings.update", "change": {"project": {"dir": "/code/web", "merge": {"name": null, "color": "blue"}}}}
        """))
    }

    @Test func `the settings carry each project's name, color and icon, and an older core's carry none`() throws {
        guard case .settings(let settings) = try decode("""
        {"type": "settings", "settings": {
          "appearance": {"theme": "dark"}, "threads": {"agent": "claude", "followUp": "steer", "compactIdle": false},
          "agents": {"claude": {"model": "default", "permissionMode": "auto"}},
          "projects": {"/code/web": {"name": "Web", "color": "blue", "icon": "public/logo.png"}, "/code/api": {}}
        }}
        """) else { Issue.record("Expected settings"); return }
        #expect(settings.projects == ["/code/web": ProjectSettings(name: "Web", color: "blue", icon: "public/logo.png"), "/code/api": ProjectSettings()])
        guard case .settings(let older) = try decode(#"{"type": "settings", "settings": {"threads": {"agent": "claude", "followUp": "steer"}, "agents": {}}}"#) else { Issue.record("Expected settings"); return }
        #expect(older.projects.isEmpty)
    }

    @Test func `a worktree's Space names its main checkout`() throws {
        func space(_ worktree: String) throws -> Space? {
            guard case .projectSpace(_, let space) = try decode("""
            {"type": "project", "project": "/w", "part": "space", "value": {"name": "w", "root": "/w", "branch": "comet/w"\(worktree)}}
            """) else { return nil }
            return space
        }
        #expect(try space(#", "worktree": {"main": "/a"}"#)?.worktree?.main == "/a")
        #expect(try space("")?.worktree == nil)
    }
}
