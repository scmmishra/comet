import CometKit
import SwiftUI

// One plugin: its settings, where it runs, and its version.
struct PluginSettingsView: View {
    let store: CometStore
    let name: String
    @Environment(\.dismiss) private var dismiss
    @State private var removing = false
    // Stays on the page while the connection is gone, so text the user typed is not lost with the list. It can hold secrets
    // in its settings, so it goes once the phone has left the Mac.
    @State private var last: PluginListing?

    private var listed: PluginListing? { store.plugin(name) }
    private var plugin: PluginListing? { store.pluginLibrary.items == nil ? last : listed }
    private var busy: Bool { !store.canSend || store.pluginLibrary.isBusy }

    var body: some View {
        let status = ManagedListStatus(list: store.pluginLibrary, connected: store.canSend, reading: "Reading the plugin…", empty: "")
        List {
            Group {
                if status.isShown { Section { status } }
                if let plugin {
                    about(plugin)
                    if !plugin.settings.isEmpty {
                        Section("Settings") {
                            ForEach(plugin.settings) { setting($0, of: plugin) }
                        }
                    }
                    runsIn(plugin)
                    if plugin.canRemove {
                        Section {
                            Button("Remove", role: .destructive) { removing = true }
                                .cometFont(16)
                                .foregroundStyle(CometTheme.red)
                                .disabled(busy)
                        }
                    }
                }
            }
            .listRowBackground(CometTheme.card2)
        }
        .settingsPage(plugin?.shownName ?? name)
        .scrollDismissesKeyboard(.interactively)
        .onChange(of: listed, initial: true) { _, listed in
            if let listed { last = listed }
        }
        .onChange(of: store.connectionState) { old, new in
            if new.hasLeftMac(of: old) { last = nil }
        }
        // The plugin was removed, here or on another device.
        .onChange(of: store.pluginLibrary.items != nil && listed == nil, initial: true) { _, gone in
            if gone { dismiss() }
        }
        .task(id: store.canSend) { if store.canSend, store.pluginLibrary.items == nil { store.loadPlugins() } }
        .confirmationDialog("Remove \(plugin?.shownName ?? name)?", isPresented: $removing, titleVisibility: .visible) {
            Button("Remove", role: .destructive) { store.removePlugin(name) }
        } message: {
            Text("Its views close on every device. Its settings stay on your Mac, for if you install it again.")
        }
    }

    private func about(_ plugin: PluginListing) -> some View {
        Section {
            if let error = plugin.error { ListFailure(message: "Cannot run", detail: error) }
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(plugin.version.map { "Version \($0)" } ?? plugin.shownName)
                        .cometFont(16)
                        .foregroundStyle(CometTheme.fg)
                    if let description = plugin.description {
                        Text(description)
                            .cometFont(14)
                            .foregroundStyle(CometTheme.fg2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 8)
                if plugin.kind == .installed, let update = plugin.update {
                    Button("Update to \(update)") { store.updatePlugin(name) }
                        .buttonStyle(MiniButtonStyle(primary: true))
                        .disabled(busy)
                        .opacity(busy ? 0.45 : 1)
                        .fixedSize()
                }
            }
            .padding(.vertical, 4)
        } footer: {
            if let origin = plugin.origin { Text(origin) }
        }
    }

    private func runsIn(_ plugin: PluginListing) -> some View {
        Section {
            toggle("Every Project", on: plugin.everywhere, enabled: !busy) { store.setPlugin(name, on: $0) }
            if !plugin.everywhere {
                ForEach(store.projects(for: plugin), id: \.self) { dir in
                    let project = store.project(dir)
                    Toggle(isOn: Binding(get: { plugin.projects.contains(dir) }, set: { store.setPlugin(name, on: $0, in: dir) })) {
                        HStack(spacing: 12) {
                            ProjectMark(store: store, project: project, size: 24)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(project.name)
                                    .cometFont(16)
                                    .foregroundStyle(CometTheme.fg)
                                Text(store.displayPath(dir))
                                    .cometFont(12.5)
                                    .foregroundStyle(CometTheme.fg2)
                                    .truncationMode(.head)
                            }
                            .lineLimit(1)
                        }
                    }
                    .disabled(busy)
                }
            }
        } header: {
            Text("Runs in")
        }
    }

    @ViewBuilder
    private func setting(_ setting: PluginSetting, of plugin: PluginListing) -> some View {
        let missing = plugin.missing.contains(setting.key)
        VStack(alignment: .leading, spacing: 6) {
            switch setting.type {
            case .string, .text:
                title(setting, missing: missing)
                PluginTextField(store: store, plugin: name, setting: setting, saved: plugin.text(setting.key))
            case .boolean:
                toggle(setting.title, on: plugin.isOn(setting.key), enabled: store.canSend) { store.setPluginSetting(name, setting.key, .bool($0)) }
            case .select(let options):
                let picked = plugin.text(setting.key)
                SettingsMenuRow(title: setting.title, value: picked ?? "Choose") {
                    ForEach(options, id: \.self) { option in
                        SettingsChoice(title: option, isOn: option == picked) { store.setPluginSetting(name, setting.key, .string(option)) }
                    }
                }
                .disabled(!store.canSend)
            case .unknown:
                title(setting, missing: missing)
                Text("Change this one on your Mac.")
                    .cometFont(13)
                    .foregroundStyle(CometTheme.fg3)
            }
            if let description = setting.description {
                Text(description)
                    .cometFont(13)
                    .foregroundStyle(CometTheme.fg2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 2)
    }

    private func title(_ setting: PluginSetting, missing: Bool) -> some View {
        Text(setting.required ? "\(setting.title) (required)" : setting.title)
            .cometFont(14, weight: .medium)
            .foregroundStyle(missing ? CometTheme.amber : CometTheme.fg2)
    }

    private func toggle(_ title: String, on: Bool, enabled: Bool, set: @escaping @MainActor (Bool) -> Void) -> some View {
        Toggle(isOn: Binding(get: { on }, set: set)) {
            Text(title)
                .cometFont(16)
                .foregroundStyle(CometTheme.fg)
        }
        .disabled(!enabled)
    }
}

// Saves when the user leaves it.
private struct PluginTextField: View {
    let store: CometStore
    let plugin: String
    let setting: PluginSetting
    let saved: String?
    @State private var draft: PluginTextDraft
    @FocusState private var typing: Bool

    init(store: CometStore, plugin: String, setting: PluginSetting, saved: String?) {
        self.store = store
        self.plugin = plugin
        self.setting = setting
        self.saved = saved
        _draft = State(initialValue: PluginTextDraft(saved: saved))
    }

    var body: some View {
        TextField(setting.title, text: $draft.text, prompt: Text(setting.type == .text ? "Text" : "Value").foregroundStyle(CometTheme.fg3), axis: setting.type == .text ? .vertical : .horizontal)
            .cometFont(16)
            .lineLimit(setting.type == .text ? 2...8 : 1...1)
            .modifier(PlainTyping())
            .submitLabel(.done)
            .focused($typing)
            .onChange(of: typing) { if !typing { save() } }
            .onChange(of: store.pluginLibrary) { old, list in
                draft.follow(list, saved: saved, editing: typing)
                // A lost connection may have taken the text before the core had it.
                if old.items == nil, !typing { save() }
            }
            .onDisappear(perform: save)
    }

    private func save() {
        guard store.canSend, store.pluginLibrary.items != nil else { return }
        draft.commit { store.setPluginSetting(plugin, setting.key, .string($0)) }
    }
}
