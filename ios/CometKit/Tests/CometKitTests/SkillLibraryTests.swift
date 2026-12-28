import Foundation
import Testing
@testable import CometKit

@MainActor
struct SkillLibraryTests {
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")

    private func decode(_ json: String) throws -> IncomingMessage {
        try JSONDecoder().decode(IncomingMessage.self, from: Data(json.utf8))
    }

    private let listed = """
    {"type": "skills", "skills": [
      {"name": "zed", "description": "", "source": "acme/tools", "path": "/s/zed", "agents": ["claude", "codex"]},
      {"name": "mine", "description": "By hand", "path": "/s/mine", "agents": ["claude"]},
      {"name": "animate", "description": "Adds motion", "source": "emil/skills", "path": "/s/animate", "agents": ["claude", "someone-new"]},
      {"name": "ask", "description": "", "source": "acme/tools", "path": "/s/ask", "agents": []}
    ]}
    """

    private func store() throws -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.requestDone]))
        store.handleIncoming(try decode(listed))
        store.sentForTesting = []
        return store
    }

    private func sent(_ store: CometStore) throws -> [NSDictionary] {
        try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? NSDictionary) }
    }

    @Test func `skills group by the repo they came from, with the ones made by hand last`() throws {
        let store = try store()
        let groups = SkillGroup.groups(store.skillLibrary.items ?? [])
        #expect(groups.map(\.source) == ["acme/tools", "emil/skills", nil])
        #expect(groups.map { $0.skills.map(\.name) } == [["ask", "zed"], ["animate"], ["mine"]])
        #expect(groups[1].skills[0].agents == [.claude], "an agent the app does not know is left out")
        #expect(SkillGroup.groups([]).isEmpty)
    }

    @Test func `each change goes out alone with its request, and the next waits for its answer`() throws {
        let store = try store()
        let animate = try #require(store.skillLibrary.items?.first { $0.name == "animate" }), mine = try #require(store.skillLibrary.items?.first { $0.name == "mine" })
        func change(_ run: () -> Void) throws -> [String: Any] {
            store.sentForTesting = []
            run()
            let reqId = try #require(store.skillLibrary.jobs.first?.reqId)
            store.updateSkills()
            var message = try #require(try sent(store).first as? [String: Any])
            #expect(try sent(store).count == 1 && message.removeValue(forKey: "reqId") as? String == reqId)
            store.handleIncoming(.done(reqId: reqId))
            #expect(!store.skillLibrary.isBusy)
            return message
        }
        #expect(try change { store.addSkills(" acme/tools@ask ") } as NSDictionary == ["type": "skill.add", "source": "acme/tools@ask"])
        #expect(try change { store.linkSkill(animate, to: .codex) } as NSDictionary == ["type": "skill.link", "name": "animate", "source": "emil/skills", "agent": "codex"])
        #expect(try change { store.removeSkills([animate]) } as NSDictionary == ["type": "skill.remove", "names": ["animate"]])
        #expect(try change { store.updateSkills(from: "acme/tools") } as NSDictionary == ["type": "skills.update", "source": "acme/tools"])
        #expect(try change { store.updateSkills() } as NSDictionary == ["type": "skills.update"])

        store.sentForTesting = []
        store.linkSkill(mine, to: .codex)
        store.addSkills("  ")
        #expect(store.sentForTesting == [] && !store.skillLibrary.isBusy, "a skill made by hand has no repo to add it from")
    }

    @Test func `a failed change says why on the page, and the list goes with the connection`() throws {
        let store = try store()
        store.loadSkills()
        #expect(try sent(store) == [["type": "skills.get"]])
        store.addSkills("ghost")
        #expect(store.skillLibrary.jobs.first?.doing == "Installing ghost…")
        store.handleIncoming(.error(message: "Comet could not install ghost", detail: "No repo named ghost.", reqId: store.skillLibrary.jobs.first?.reqId))
        #expect(store.skillLibrary.failure == .init(message: "Comet could not install ghost", detail: "No repo named ghost.") && store.notice == nil)
        store.handleIncoming(try decode(#"{"type": "skills", "skills": [], "problem": "Install Node.js."}"#))
        #expect(store.skillLibrary.problem == "Install Node.js.")
        store.handleConnectionEvent(.reconnecting(reason: "gone"))
        #expect(store.skillLibrary == ManagedList())
    }

    @Test func `what the user typed to install stays until it is installed`() throws {
        let store = try store()
        var draft = SourceDraft()
        #expect(!draft.isReady)
        draft.text = "ghost"
        draft.sent(store.addSkills(draft.text))
        draft.follow(store.skillLibrary)
        #expect(draft.text == "ghost" && draft.isRunning)
        store.handleIncoming(.error(message: "No", detail: nil, reqId: store.skillLibrary.jobs.first?.reqId))
        draft.follow(store.skillLibrary)
        #expect(draft.text == "ghost" && !draft.isRunning)

        draft.sent(store.addSkills(draft.text))
        store.handleConnectionEvent(.reconnecting(reason: "gone"))
        draft.follow(store.skillLibrary)
        #expect(draft.text == "ghost" && !draft.isRunning, "the core may never have had it")

        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.requestDone]))
        store.handleIncoming(try decode(listed))
        draft.sent(store.addSkills(draft.text))
        store.handleIncoming(.done(reqId: try #require(store.skillLibrary.jobs.first?.reqId)))
        draft.follow(store.skillLibrary)
        #expect(draft.text == "")
        draft.text = "next"
        draft.follow(store.skillLibrary)
        #expect(draft.text == "next", "a change someone else made")
    }

    @Test func `what an old core refused stays typed, though its done still comes`() throws {
        let store = try store()
        var draft = SourceDraft()
        draft.text = "ghost"
        draft.sent(store.addSkills(draft.text))
        let reqId = try #require(store.skillLibrary.jobs.first?.reqId)
        store.handleIncoming(.error(message: "Comet could not install ghost", detail: "No repo named ghost.", reqId: nil))
        store.handleIncoming(.done(reqId: reqId))
        draft.follow(store.skillLibrary)
        #expect(draft.text == "ghost" && !draft.isRunning)
        #expect(store.skillLibrary.failure?.detail == "No repo named ghost.")
    }
}
