import Foundation

// A plugin's text setting while the user types it. The core can refuse the text, so it stays until the core has it.
public struct PluginTextDraft: Sendable, Equatable {
    private struct Asked: Sendable, Equatable {
        let reqId: String
        let text: String
    }

    private var draft: SettingDraft
    // The text sent last. The core takes texts in the order they were sent.
    private var asked: Asked?
    // The core would refuse the same text again.
    private var refused = false

    public init(saved: String?) {
        draft = SettingDraft(saved: saved)
    }

    public var text: String {
        get { draft.text }
        set {
            if newValue != draft.text { refused = false }
            draft.text = newValue
        }
    }

    // `save` answers with the request's id, or nil when nothing was sent. Empty text clears the setting.
    public mutating func commit(_ save: (String) -> String?) {
        guard !refused, asked?.text != draft.text, let change = draft.change else { return }
        let value = if case .set(let text) = change { text } else { "" }
        asked = save(value).map { Asked(reqId: $0, text: draft.text) }
    }

    // Takes in what the core sent. A list with no items is one a lost connection cleared, so it says nothing of the
    // setting, and the core may never have had the text.
    public mutating func follow(_ list: ManagedList<PluginListing>, saved: String?, editing: Bool) {
        guard list.items != nil else {
            asked = nil
            return
        }
        // A list that comes before the answer may still hold an earlier text.
        draft.sync(saved: saved, editing: editing || asked != nil)
        guard let answered = asked, !list.runs(answered.reqId) else { return }
        asked = nil
        guard draft.text == answered.text else { return }
        // A setting cleared here shows the default the plugin falls back to.
        if list.failure(of: answered.reqId) == nil { draft = SettingDraft(saved: saved) } else { refused = true }
    }
}

extension CometStore {
    public func plugin(_ name: String) -> PluginListing? {
        pluginLibrary.items?.first { $0.name == name }
    }

    // The folders a plugin can be turned on in: the listed projects, then any other it is on in.
    public func projects(for plugin: PluginListing) -> [String] {
        let listed = listedProjects.map(\.dir)
        return listed + plugin.projects.filter { !listed.contains($0) }
    }

    public func loadPlugins() {
        guard !demoMode else { return }
        sendOutbound { try OutboundMessage.pluginsGet() }
    }

    // An npm name, `github:owner/repo`, a git URL, a tarball or a folder on the Mac.
    @discardableResult
    public func addPlugin(_ source: String) -> String? {
        let source = source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !source.isEmpty else { return nil }
        return change(\.pluginLibrary, source, doing: "Installing \(source)…") { try OutboundMessage.pluginAdd(source: source, reqId: $0) }
    }

    public func removePlugin(_ name: String) {
        change(\.pluginLibrary, name, doing: "Removing \(name)…") { try OutboundMessage.pluginRemove(name, reqId: $0) }
    }

    public func updatePlugin(_ name: String) {
        change(\.pluginLibrary, name, doing: "Updating \(name)…") { try OutboundMessage.pluginsUpdate(names: [name], reqId: $0) }
    }

    // In one project, or everywhere.
    public func setPlugin(_ name: String, on: Bool, in project: String? = nil) {
        change(\.pluginLibrary, name, doing: "Turning \(name) \(on ? "on" : "off")…") { try OutboundMessage.pluginToggle(name, on: on, project: project, reqId: $0) }
    }

    // Goes at once, whatever else runs. The core takes the changes to its plugins one after another.
    @discardableResult
    public func setPluginSetting(_ name: String, _ key: String, _ value: JSONValue) -> String? {
        change(\.pluginLibrary, name, doing: "Saving…", queues: true) { try OutboundMessage.pluginSetting(name, key: key, value: value, reqId: $0) }
    }
}
