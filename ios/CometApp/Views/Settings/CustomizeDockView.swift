import CometKit
import SwiftUI

struct CustomizeDockView: View {
    @Bindable var store: CometStore
    var showClose = false
    @Environment(\.dismiss) private var dismiss
    @State private var pickingIconFor: IconTarget?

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
        .sheet(item: $pickingIconFor) { target in
            WorkspaceIconPickerSheet(title: target.title, key: target.id, dock: store.dock)
                .presentationDetents([.medium])
                .presentationDragIndicator(.visible)
                .presentationCornerRadius(34)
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
            Button {
                pickingIconFor = IconTarget(id: key, title: tab.title)
            } label: {
                WorkspaceGlyph(
                    icon: store.dock.icon(for: key), monogram: WorkspaceDockPrefs.monogram(for: tab.title), size: 17
                )
                .foregroundStyle(CometTheme.fg)
                .frame(width: 34, height: 34)
                .background(CometTheme.fill2, in: .rect(cornerRadius: 10))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Change icon for \(tab.title)")
            VStack(alignment: .leading, spacing: 2) {
                Text(tab.title)
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(CometTheme.fg)
                HStack(spacing: 5) {
                    let project = store.project(tab.project)
                    ProjectMark(store: store, project: project, size: 13)
                    Text(project.name)
                }
                .font(.system(size: 12.5))
                .foregroundStyle(CometTheme.fg2)
            }
            .lineLimit(1)
            Spacer()
            Toggle(
                "Pin \(tab.title)",
                isOn: Binding(get: { store.dock.isPinned(key) }, set: { store.dock.setPinned(key, $0) })
            )
            .labelsHidden()
        }
    }
}

private struct IconTarget: Identifiable {
    let id: String
    let title: String
}

private struct WorkspaceIconPickerSheet: View {
    let title: String
    let key: String
    let dock: WorkspaceDockPrefs
    @Environment(\.dismiss) private var dismiss

    private static let choices: [String?] = [nil] + WorkspaceDockPrefs.iconChoices
    private static let columns = Array(repeating: GridItem(.flexible(), spacing: 10), count: 6)

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                Text("Icon for \(title)")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(CometTheme.fg)
                    .lineLimit(1)
                LazyVGrid(columns: Self.columns, spacing: 10) {
                    ForEach(Self.choices, id: \.self) { cell($0) }
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 28)
        }
        .background(CometTheme.sheet)
    }

    private func cell(_ symbol: String?) -> some View {
        let isOn = dock.icon(for: key) == symbol
        let shape = RoundedRectangle(cornerRadius: 12)
        return Button {
            dock.setIcon(symbol, for: key)
            dismiss()
        } label: {
            WorkspaceGlyph(icon: symbol, monogram: WorkspaceDockPrefs.monogram(for: title), active: isOn)
                .foregroundStyle(isOn ? CometTheme.accent : CometTheme.fg)
                .frame(maxWidth: .infinity, minHeight: 48)
                .background(isOn ? CometTheme.accent.opacity(0.15) : CometTheme.card2, in: shape)
                .overlay { if isOn { shape.strokeBorder(CometTheme.accent, lineWidth: 1.5) } }
                .contentShape(shape)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(symbol ?? "Initials")
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

struct WorkspaceGlyph: View {
    let icon: String?
    let monogram: String
    var size: CGFloat = 18
    var active = false

    var body: some View {
        if let icon {
            Image(systemName: icon)
                .font(.system(size: size, weight: .medium))
        } else {
            Text(monogram)
                .font(.system(size: 9.5, weight: .heavy))
                .frame(width: 20, height: 20)
                .background(active ? CometTheme.accent.opacity(0.2) : CometTheme.fill2, in: .rect(cornerRadius: 6))
        }
    }
}
