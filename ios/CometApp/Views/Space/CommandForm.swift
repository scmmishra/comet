import CometKit
import SwiftUI

// Adds a command or a group of them, or changes one. It closes once the core took the change.
struct CommandForm: View {
    @Bindable var store: CometStore
    @State private var deleting = false

    var body: some View {
        NavigationStack {
            if let draft = Binding($store.commandDraft) {
                form(draft)
            }
        }
        .presentationCornerRadius(34)
        .presentationSizing(.form)
        .interactiveDismissDisabled(saving)
    }

    private var saving: Bool { store.isSavingCommands }
    // One change to a project's commands runs at a time.
    private func busy(_ draft: CommandDraft) -> Bool { store[commands: draft.project].isBusy }

    private func form(_ draft: Binding<CommandDraft>) -> some View {
        List {
            Group {
                if let failure = store.commandFormFailure {
                    Section { ListFailure(message: failure.message, detail: failure.detail) }
                }
                Section(draft.wrappedValue.isGroup ? "Group Name" : "Name") {
                    field("Name", text: draft.name, prompt: "Dev server")
                }
                if draft.wrappedValue.isGroup {
                    ForEach(draft.processes) { process in
                        Section {
                            field("Process Name", text: process.name, prompt: "web")
                            command(process.command)
                            Button("Remove Process", role: .destructive) { draft.wrappedValue.remove(process.wrappedValue) }
                                .foregroundStyle(CometTheme.red)
                        }
                    }
                } else {
                    Section("Command") { command(draft.processes[0].command) }
                }
                Section {
                    Button("Add Process", systemImage: "plus") { draft.wrappedValue.addProcess() }
                } footer: {
                    Text(draft.wrappedValue.isGroup ? "The processes of a group run and stop together." : "Comet runs it on your Mac, in the project’s folder.")
                }
                if let entry = draft.wrappedValue.entry {
                    Section {
                        Button(entry.ids.count > 1 ? "Delete Group" : "Delete Command", role: .destructive) { deleting = true }
                            .foregroundStyle(CometTheme.red)
                            .disabled(busy(draft.wrappedValue))
                            .alert(entry.deleteQuestion, isPresented: $deleting) {
                                Button("Cancel", role: .cancel) {}
                                Button("Delete", role: .destructive) { store.removeCommands(entry, project: draft.wrappedValue.project) }
                            }
                    }
                }
            }
            .listRowBackground(CometTheme.card2)
            .disabled(saving)
        }
        .settingsPage(draft.wrappedValue.title)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("Cancel") { store.commandDraft = nil }
            }
            ToolbarItem(placement: .confirmationAction) {
                Button(saving ? "Saving…" : "Save", action: store.saveCommands)
                    .disabled(busy(draft.wrappedValue) || !draft.wrappedValue.isReady)
            }
        }
    }

    private func field(_ label: String, text: Binding<String>, prompt: String) -> some View {
        TextField(label, text: text, prompt: Text(prompt).foregroundStyle(CometTheme.fg3))
            .cometFont(16)
            .modifier(PlainTyping())
    }

    private func command(_ text: Binding<String>) -> some View {
        TextField("Command", text: text, prompt: Text("bun run dev").foregroundStyle(CometTheme.fg3), axis: .vertical)
            .cometFont(14, design: .monospaced)
            // This keyboard types plain quotes, which a shell needs.
            .keyboardType(.asciiCapable)
            .lineLimit(1...6)
            .modifier(PlainTyping())
    }
}
