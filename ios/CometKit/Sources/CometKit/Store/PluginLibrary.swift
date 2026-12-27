import Foundation

// A plugin's text setting while the user types it. The core can refuse the text, and other changes to the plugins run
// alone, so the text may have to wait. It stays until the core has it.
public struct PluginTextDraft: Sendable, Equatable {
    private struct Asked: Sendable, Equatable {
        let reqId: String
        let text: String
    }

    private var draft: SettingDraft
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

    // `save` answers with the request's id, or nil while another change runs. Empty text clears the setting.
    public mutating func commit(_ save: (String) -> String?) {
        guard asked == nil, !refused, let change = draft.change else { return }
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
        draft.sync(saved: saved, editing: editing)
        guard let answered = asked, list.job?.reqId != answered.reqId else { return }
        asked = nil
        guard draft.text == answered.text else { return }
        // A setting cleared here shows the default the plugin falls back to.
        if list.failure == nil { draft = SettingDraft(saved: saved) } else { refused = true }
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

    @discardableResult
    public func setPluginSetting(_ name: String, _ key: String, _ value: JSONValue) -> String? {
        change(\.pluginLibrary, name, doing: "Saving…") { try OutboundMessage.pluginSetting(name, key: key, value: value, reqId: $0) }
    }
}
