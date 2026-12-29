import CometKit
import SwiftUI

struct CustomizeDockView: View {
    @Bindable var store: CometStore
    var showClose = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let workspaces = store.allWorkspaceTabs
        let pinned = store.dock.pinnedKeys.compactMap { key in
            workspaces.first { store.workspaceKey(for: $0) == key }
        }
        let unpinned = workspaces.filter { tab in !pinned.contains { $0.id == tab.id } }

        List {
            Section {
                ForEach(pinned, id: \.id) { row($0) }
                    .onMove { store.dock.movePinned(fromOffsets: $0, toOffset: $1) }
            } header: {
                Text("Pinned in Bar (up to \(WorkspaceDockPrefs.maxPinned))")
            } footer: {
                if unpinned.isEmpty { footer }
            }
            .listRowBackground(CometTheme.card2)

            if !unpinned.isEmpty {
                Section {
                    ForEach(unpinned, id: \.id) { row($0) }
                } header: {
                    Text("In More Menu")
                } footer: {
                    footer
                }
                .listRowBackground(CometTheme.card2)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(CometTheme.sheet)
        .navigationTitle("Customize Dock")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if showClose {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(role: .close) { dismiss() }
                }
            }
        }
    }

    private var footer: some View {
        Text(
            "With 1–2 open workspaces, every workspace appears in the bar. At 3+, pinned workspaces stay one tap away while others live under More and stay swipeable on Home. Tap any icon to customize it."
        )
    }

    private func row(_ tab: TabInfo) -> some View {
        let key = store.workspaceKey(for: tab)
        return HStack(spacing: 12) {
            WorkspaceRow(store: store, tab: tab)
            Toggle(
                "Pin \(tab.title)",
                isOn: Binding(get: { store.dock.isPinned(key) }, set: { store.dock.setPinned(key, $0) })
            )
            .labelsHidden()
        }
    }
}
