import CometKit
import SwiftUI

// The project's commands: each runs and stops from its row, and is changed from the row's menu.
struct CommandsGroup: View {
    @Bindable var store: CometStore
    let project: String
    @State private var deleting: CommandEntry?
    @Environment(\.openTarget) private var openTarget

    var body: some View {
        SheetGroup(label: "Commands") {
            ForEach(store.commandEntries(project: project)) { entry in
                ScriptRow(entry: entry, canSend: store.canSend, onOutput: store.readsTerminals ? { openTarget?(.terminal($0)) } : nil) {
                    store.runCommands(project: project, ids: entry.ids)
                } onStop: {
                    store.stopCommands(project: project, ids: entry.ids)
                }
                .contentShape(Rectangle())
                .contextMenu {
                    Button("Edit…", systemImage: "pencil") { store.editCommands(entry, project: project) }
                    Button("Delete", systemImage: "trash", role: .destructive) { deleting = entry }
                }
                .disabled(!store.canSend)
                SheetDivider()
            }
            Button { store.addCommand(project: project) } label: {
                Label("Add Command", systemImage: "plus")
                    .cometFont(16)
                    .foregroundStyle(store.canSend ? CometTheme.accent : CometTheme.fg3)
                    .padding(.horizontal, 16)
                    .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!store.canSend)
            .hoverEffect(.highlight)
        }
        .alert(deleting?.deleteQuestion ?? "", isPresented: Binding { deleting != nil } set: { if !$0 { deleting = nil } }, presenting: deleting) { entry in
            Button("Cancel", role: .cancel) {}
            Button("Delete", role: .destructive) { store.removeCommands(entry, project: project) }
        }
        .sheet(item: $store.commandDraft) { _ in CommandForm(store: store) }
    }
}
