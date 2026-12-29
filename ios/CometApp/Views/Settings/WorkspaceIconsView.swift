import CometKit
import SwiftUI

// The phone has no dock to pin a workspace in, so it offers only their icons.
struct WorkspaceIconsView: View {
    let store: CometStore

    var body: some View {
        List {
            Section {
                ForEach(store.workspaceChoices) { WorkspaceRow(store: store, workspace: $0) }
            } footer: {
                Text("The button that switches workspaces shows the icon of the one on screen. Tap an icon to change it.")
            }
            .listRowBackground(CometTheme.card2)
        }
        .settingsPage("Workspace Icons")
    }
}

// A workspace, open or not, with its icon as a button that changes it.
struct WorkspaceRow: View {
    let store: CometStore
    let workspace: WorkspaceChoice
    @State private var pickingIcon = false

    var body: some View {
        let key = store.workspaceKey(for: workspace)
        HStack(spacing: 12) {
            Button {
                pickingIcon = true
            } label: {
                WorkspaceGlyph(
                    icon: store.dock.icon(for: key), monogram: WorkspaceDockPrefs.monogram(for: workspace.title), size: 17
                )
                .foregroundStyle(CometTheme.fg)
                .frame(width: 34, height: 34)
                .background(CometTheme.fill2, in: .rect(cornerRadius: 10))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Change icon for \(workspace.title)")
            VStack(alignment: .leading, spacing: 2) {
                Text(workspace.title)
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(CometTheme.fg)
                HStack(spacing: 5) {
                    let project = store.project(workspace.project)
                    ProjectMark(store: store, project: project, size: 13)
                    Text(project.name)
                }
                .font(.system(size: 12.5))
                .foregroundStyle(CometTheme.fg2)
            }
            .lineLimit(1)
            Spacer()
        }
        .sheet(isPresented: $pickingIcon) {
            WorkspaceIconPickerSheet(title: workspace.title, key: key, dock: store.dock)
                .presentationDetents([.medium])
                .presentationDragIndicator(.visible)
                .presentationCornerRadius(34)
        }
    }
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
