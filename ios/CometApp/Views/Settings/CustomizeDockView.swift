import CometKit
import SwiftUI

struct CustomizeDockView: View {
    @Bindable var store: CometStore
    var showClose = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let workspaces = store.workspaceChoices
        let pinned = store.dock.pinnedKeys.compactMap { key in
            workspaces.first { store.workspaceKey(for: $0) == key }
        }
        let unpinned = workspaces.filter { !pinned.contains($0) }

        List {
            Section {
                ForEach(pinned) { row($0) }
                    .onMove { store.dock.movePinned(fromOffsets: $0, toOffset: $1) }
            } header: {
                Text("Pinned in Bar (up to \(WorkspaceDockPrefs.maxPinned))")
            } footer: {
                if unpinned.isEmpty { footer }
            }
            .listRowBackground(CometTheme.card2)

            if !unpinned.isEmpty {
                Section {
                    ForEach(unpinned) { row($0) }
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
            "With 1 or 2 workspaces, all of them show in the bar. With 3 or more, the pinned ones show and the rest are under More. Tap an icon to change it."
        )
    }

    private func row(_ workspace: WorkspaceChoice) -> some View {
        let key = store.workspaceKey(for: workspace)
        return HStack(spacing: 12) {
            WorkspaceRow(store: store, workspace: workspace)
            Toggle(
                "Pin \(workspace.title)",
                isOn: Binding(get: { store.dock.isPinned(key) }, set: { store.dock.setPinned(key, $0) })
            )
            .labelsHidden()
        }
    }
}
