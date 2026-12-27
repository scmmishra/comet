import Foundation
import Testing
@testable import CometKit

@MainActor
struct PluginLibraryTests {
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
    private let web = "/code/web", api = "/code/api"

    private func decode(_ json: String) throws -> IncomingMessage {
        try JSONDecoder().decode(IncomingMessage.self, from: Data(json.utf8))
    }

    private func linear(label: String = "Ada", on: String = #""everywhere": false, "projects": ["/code/web", "/code/old"]"#) -> String {
        """
        {"name": "linear", "kind": "installed", "source": "comet-linear", "title": "Linear", "version": "1.2.0", "description": "Issues", "update": "1.3.0", \(on), "settings": [
          {"key": "label", "title": "Label", "type": "string", "required": true}, {"key": "rules", "title": "Rules", "type": "text", "default": "Be kind"},
          {"key": "loud", "title": "Loud", "type": "boolean"}, {"key": "size", "title": "Size", "type": "select", "options": ["small", "large"]}, {"key": "when", "title": "When", "type": "date"}
        ], "values": {"label": "\(label)", "rules": "Be kind", "loud": true, "size": "small"}, "missing": []}
        """
    }

    private let mine = #"{"name": "mine", "kind": "local", "error": "index.tsx is missing.", "everywhere": true, "projects": [], "settings": [], "values": {}, "missing": ["repo"]}"#

    private func list(_ store: CometStore, _ plugins: String...) throws {
        store.handleIncoming(try decode(#"{"type": "plugins", "plugins": [\#(plugins.joined(separator: ","))]}"#))
    }

    private func connect(_ store: CometStore) {
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.requestDone]))
    }

    private func store() throws -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        connect(store)
        store.handleIncoming(.recent(projects: [web, api]))
        try list(store, linear(), mine)
        store.sentForTesting = []
        return store
    }

    private func sent(_ store: CometStore) throws -> [NSDictionary] {
        try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? NSDictionary) }
    }

    private func answer(_ store: CometStore, refused: String? = nil) throws {
        let reqId = try #require(store.pluginLibrary.jobs.first?.reqId)
        store.handleIncoming(refused.map { .error(message: "Comet could not save it", detail: $0, reqId: reqId) } ?? .done(reqId: reqId))
    }

    @Test func `a plugin says where it came from, where it runs and what it needs`() throws {
        let store = try store()
        let linear = try #require(store.plugin("linear")), mine = try #require(store.plugin("mine"))
        #expect((linear.shownName, linear.kind, linear.version, linear.update) == ("Linear", .installed, "1.2.0", "1.3.0"))
        #expect(linear.settings.map(\.type) == [.string, .text, .boolean, .select(["small", "large"]), .unknown])
        #expect(linear.text("label") == "Ada" && linear.isOn("loud") && !linear.isOn("size") && linear.text("gone") == nil)
        #expect((linear.summary, linear.origin) == ("2 projects", "Installed from comet-linear"))
        #expect((mine.shownName, mine.summary, mine.origin) == ("mine", "Cannot run", "Made by hand in ~/.comet/plugins. Comet does not change it."))
        try list(store, #"{"name": "a", "kind": "linked", "source": "/code/a", "everywhere": true, "projects": [], "settings": [], "values": {}, "missing": ["repo"]}"#, #"{"name": "b", "kind": "borrowed", "everywhere": false, "projects": [], "settings": [], "values": {}, "missing": []}"#)
        #expect(store.plugin("a")?.summary == "Needs setup" && store.plugin("a")?.origin == "Linked to /code/a")
        #expect(store.plugin("b")?.summary == "Off" && store.plugin("b")?.canRemove == false, "a kind of a newer core is left alone")
    }

    @Test func `a plugin offers the listed projects, and the others it is on in`() throws {
        let store = try store()
        #expect(store.projects(for: try #require(store.plugin("linear"))) == [web, api, "/code/old"])
    }

    @Test func `each change goes out alone with its request`() throws {
        let store = try store()
        func change(_ run: () -> Void) throws -> NSDictionary {
            store.sentForTesting = []
            run()
            store.removePlugin("mine")
            var message = try #require(try sent(store).first as? [String: Any])
            #expect(try sent(store).count == 1 && message.removeValue(forKey: "reqId") as? String == store.pluginLibrary.jobs.first?.reqId)
            try answer(store)
            return message as NSDictionary
        }
        store.loadPlugins()
        #expect(try sent(store) == [["type": "plugins.get"]])
        #expect(try change { store.addPlugin(" github:acme/x ") } == ["type": "plugin.add", "source": "github:acme/x"])
        #expect(try change { store.removePlugin("linear") } == ["type": "plugin.remove", "name": "linear"])
        #expect(try change { store.updatePlugin("linear") } == ["type": "plugins.update", "names": ["linear"]])
        #expect(try change { store.setPlugin("linear", on: true) } == ["type": "plugin.toggle", "name": "linear", "on": true])
        #expect(try change { store.setPlugin("linear", on: false, in: web) } == ["type": "plugin.toggle", "name": "linear", "on": false, "project": web])
        #expect(try change { store.setPluginSetting("linear", "loud", .bool(false)) } == ["type": "plugin.setting", "name": "linear", "key": "loud", "value": false])
        #expect(try change { store.setPluginSetting("linear", "size", .string("large")) } == ["type": "plugin.setting", "name": "linear", "key": "size", "value": "large"])
        store.sentForTesting = []
        store.addPlugin(" ")
        #expect(store.sentForTesting == [])
    }

    @Test func `a refused change shows on the page, and the list goes with the connection`() throws {
        let store = try store()
        store.addPlugin("ghost")
        try answer(store, refused: "ghost is not on npm.")
        #expect(store.pluginLibrary.failure?.detail == "ghost is not on npm." && store.notice == nil)
        store.handleIncoming(try decode(#"{"type": "plugins", "plugins": [], "problem": "plugins.json is not valid JSON."}"#))
        #expect(store.pluginLibrary.problem == "plugins.json is not valid JSON.")
        store.unpair()
        #expect(store.pluginLibrary == ManagedList())
    }

    // MARK: - Text settings

    private func follow(_ draft: inout PluginTextDraft, _ store: CometStore, editing: Bool = false) {
        draft.follow(store.pluginLibrary, saved: store.plugin("linear")?.text("label"), editing: editing)
    }

    private func commit(_ draft: inout PluginTextDraft, _ store: CometStore) {
        draft.commit { store.setPluginSetting("linear", "label", .string($0)) }
    }

    @Test func `text the core refuses stays, and goes again only once the user changes it`() throws {
        let store = try store()
        var draft = PluginTextDraft(saved: "Ada")
        commit(&draft, store)
        #expect(store.sentForTesting == [], "nothing to save")
        draft.text = "two\nlines"
        commit(&draft, store)
        commit(&draft, store)
        #expect(try sent(store).map { $0["value"] as? String } == ["two\nlines"])
        try answer(store, refused: "Label must be a value that is one line.")
        follow(&draft, store)
        #expect(draft.text == "two\nlines")
        commit(&draft, store)
        #expect(try sent(store).count == 1, "the same text would be refused again")
        draft.text = "one line"
        commit(&draft, store)
        #expect(try sent(store).count == 2)
        try list(store, linear(label: "one line"))
        try answer(store)
        follow(&draft, store)
        commit(&draft, store)
        #expect(draft.text == "one line" && !store.pluginLibrary.isBusy)
    }

    @Test func `text goes while another change runs, and one that a lost connection cut off goes again`() throws {
        let store = try store()
        var draft = PluginTextDraft(saved: "Ada")
        store.updatePlugin("linear")
        store.sentForTesting = []
        draft.text = "Bo"
        commit(&draft, store)
        #expect(try sent(store).map { $0["value"] as? String } == ["Bo"], "the page may close before the update ends")
        try answer(store, refused: "No network.")
        follow(&draft, store)
        #expect(draft.text == "Bo", "the update was refused, not the text")
        commit(&draft, store)
        #expect(try sent(store).count == 1, "it is on its way")

        store.handleConnectionEvent(.reconnecting(reason: "gone"))
        follow(&draft, store)
        #expect(draft.text == "Bo", "the core may never have had it")
        connect(store)
        try list(store, linear(), mine)
        follow(&draft, store)
        store.sentForTesting = []
        commit(&draft, store)
        #expect(try sent(store).first?["value"] as? String == "Bo")
    }

    @Test func `cleared text shows the default the plugin falls back to, and what is typed meanwhile stays`() throws {
        let store = try store()
        var draft = PluginTextDraft(saved: "Ada")
        draft.text = " "
        commit(&draft, store)
        #expect(try sent(store).first?["value"] as? String == "")
        // The plugin's own default is what it had, so the list comes back the same.
        try answer(store)
        follow(&draft, store)
        #expect(draft.text == "Ada")
        store.sentForTesting = []
        commit(&draft, store)
        #expect(store.sentForTesting == [])

        draft.text = "Bo"
        commit(&draft, store)
        draft.text = "Bob"
        try list(store, linear(label: "Bo"))
        try answer(store)
        follow(&draft, store, editing: true)
        #expect(draft.text == "Bob")
        commit(&draft, store)
        #expect(try sent(store).last?["value"] as? String == "Bob")
    }

    @Test func `text changed again while the last one is on its way goes too, and a list in between does not undo it`() throws {
        let store = try store()
        var draft = PluginTextDraft(saved: "Ada")
        for text in ["Bo", "Bob"] {
            draft.text = text
            commit(&draft, store)
        }
        #expect(try sent(store).map { $0["value"] as? String } == ["Bo", "Bob"])
        try list(store, linear(label: "Bo"))
        try answer(store)
        follow(&draft, store)
        #expect(draft.text == "Bob")
        try answer(store, refused: "Too long.")
        follow(&draft, store)
        #expect(draft.text == "Bob", "a refused text stays")
    }

    @Test func `text saved with spaces around it is no change`() {
        #expect(SettingDraft(saved: " padded\n").change == nil)
    }
}
