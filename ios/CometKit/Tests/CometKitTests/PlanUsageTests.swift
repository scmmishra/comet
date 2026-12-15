import Foundation
import Testing
@testable import CometKit

@MainActor
struct PlanUsageTests {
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
          {"id": "claude", "name": "Claude Code", "state": "ready", "features": [], "models": [], "account": {"email": "me@example.com", "plan": "max"},
           "usage": {"windows": [{"id": "five_hour", "label": "Session", "percent": 42, "resetsAt": "2030-01-01T10:00:00.000Z"}, {"id": "seven_day", "label": "This week", "percent": 18}]}},
          {"id": "codex", "name": "Codex", "state": "signed-out", "problem": "Sign in to Codex.", "features": [], "models": []},
          {"id": "antigravity", "name": "Antigravity", "state": "missing", "features": [], "models": [], "usageProblem": "agy could not read your plan usage."}
        ]}
        """))
        store.sentForTesting = []
        return store
    }

    @Test func `the agents list carries each agent's plan and usage, and an agent not installed shows no usage problem`() throws {
        let store = try store()
        let claude = try #require(store.agent(.claude))
        #expect(claude.planTitle == "Max plan")
        #expect(claude.usage?.windows.map(\.percent) == [42, 18])
        #expect(claude.usage?.windows.first?.resetDate == Date(timeIntervalSince1970: 1_893_492_000))
        #expect(store.agent(.codex)?.planTitle == "Plan usage")
        #expect(store.planUsageAgents.map(\.id) == [.claude])
        #expect(store.highestPlanUsage == 42)
    }

    @Test func `a patch changes only the fields it names, and a null clears one`() throws {
        let store = try store()
        store.handleIncoming(try decode(#"{"type": "agent.patch", "id": "codex", "usageProblem": "Codex could not read your plan usage."}"#))
        #expect(store.agent(.codex)?.problem == "Sign in to Codex.", "a patch without a problem keeps it")
        #expect(store.planUsageAgents.map(\.id) == [.claude, .codex])

        store.handleIncoming(try decode(#"{"type": "agent.patch", "id": "codex", "state": "ready", "problem": null, "usageProblem": null, "account": {"plan": "pro"}, "usage": {"windows": [{"id": "primary", "label": "Session", "percent": 96}]}}"#))
        let codex = try #require(store.agent(.codex))
        #expect(codex.problem == nil && codex.usageProblem == nil)
        #expect(codex.planTitle == "Pro plan")
        #expect(codex.usage?.windows.first?.level == .full)

        store.handleIncoming(try decode(#"{"type": "agent.patch", "id": "claude", "usage": null}"#))
        #expect(store.agent(.claude)?.usage == nil)
        #expect(store.highestPlanUsage == 96)
        #expect(store.agent(.claude)?.planTitle == "Max plan")
    }

    @Test func `a refresh asks the core for fresh usage, and demo mode asks nothing`() throws {
        let store = try store()
        store.refreshPlanUsage()
        #expect(store.sentForTesting == [#"{"type":"usage.get"}"#])
        store.enableDemoMode()
        store.sentForTesting = []
        store.refreshPlanUsage()
        #expect(store.sentForTesting == [])
        #expect(store.planUsageAgents.map(\.id) == [.claude, .codex, .antigravity])
    }

    @Test func `a window says when it resets, as the Mac does, and how full it is`() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.locale = Locale(identifier: "en_GB")
        calendar.timeZone = try #require(TimeZone(identifier: "UTC"))
        let now = Date(timeIntervalSince1970: 1_893_492_000)
        func window(in seconds: Double?, percent: Double = 10) -> UsageWindow {
            UsageWindow(id: "w", label: "Session", percent: percent, resetsAt: seconds.map { ISO8601DateFormatter().string(from: now.addingTimeInterval($0)) })
        }
        #expect(window(in: nil).resetLabel(now: now, calendar: calendar) == nil)
        #expect(window(in: -60).resetLabel(now: now, calendar: calendar) == "Resets now")
        #expect(window(in: 42 * 60).resetLabel(now: now, calendar: calendar) == "Resets in 42 min")
        #expect(window(in: 3 * 3600 + 12 * 60).resetLabel(now: now, calendar: calendar) == "Resets in 3 h 12 min")
        #expect(window(in: 2 * 86_400).resetLabel(now: now, calendar: calendar) == "Resets Thursday 10:00")
        #expect(window(in: nil, percent: 79).level == .normal)
        #expect(window(in: nil, percent: 80).level == .high)
        #expect(window(in: nil, percent: 95).level == .full)
        #expect(window(in: nil, percent: 130).fraction == 1)
    }
}
