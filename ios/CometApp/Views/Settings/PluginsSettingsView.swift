import CometKit
import SwiftUI

// The plugins on the Mac: what each adds, and where it runs.
struct PluginsSettingsView: View {
    let store: CometStore

    var body: some View {
        let status = ManagedListStatus(list: store.pluginLibrary, connected: store.canSend, reading: "Reading the plugins…", empty: "No plugins yet.")
        List {
            Group {
                Section {
                    SourceField(label: "Plugin source", prompt: "github:owner/repo", list: store.pluginLibrary, enabled: store.canSend) { store.addPlugin($0) }
                } header: {
                    Text("Install a plugin")
                } footer: {
                    Text("An npm name, github:owner/repo, a git URL, or a folder on your Mac. A plugin runs code on your Mac as you, so install only one you trust.")
                }
                if status.isShown { Section { status } }
                if let plugins = store.pluginLibrary.items, !plugins.isEmpty {
                    Section {
                        ForEach(plugins) { plugin in
                            NavigationLink(value: SettingsPage.plugin(plugin.name)) { row(plugin) }
                        }
                    }
                }
            }
            .listRowBackground(CometTheme.card2)
        }
        .settingsPage("Plugins")
        .scrollDismissesKeyboard(.interactively)
        .task(id: store.canSend) { if store.canSend { store.loadPlugins() } }
    }

    private func row(_ plugin: PluginListing) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                Text(plugin.shownName)
                    .cometFont(16)
                    .foregroundStyle(CometTheme.fg)
                Spacer(minLength: 8)
                Text(plugin.update == nil || !plugin.missing.isEmpty || plugin.error != nil ? plugin.summary : "Update")
                    .cometFont(14)
                    .foregroundStyle(plugin.error != nil ? CometTheme.red : plugin.missing.isEmpty ? CometTheme.fg2 : CometTheme.amber)
            }
            .lineLimit(1)
            if let description = plugin.description {
                Text(description)
                    .cometFont(13)
                    .foregroundStyle(CometTheme.fg2)
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}
