import CometKit
import SwiftUI

// Adds a server, or changes one. It closes once the core took it, and also when the connection goes, since it holds the
// server's secrets.
struct McpServerForm: View {
    @Bindable var store: CometStore

    var body: some View {
        NavigationStack {
            if let draft = Binding($store.mcpDraft) {
                form(draft)
            }
        }
        .presentationCornerRadius(34)
        .presentationSizing(.form)
        .interactiveDismissDisabled(saving)
    }

    private var saving: Bool { store.isSavingMcpServer }

    private func form(_ draft: Binding<McpServerDraft>) -> some View {
        List {
            Group {
                if let failure = store.mcpFormFailure {
                    Section { ListFailure(message: failure.message, detail: failure.detail) }
                }
                Section {
                    field("Name", text: draft.name, prompt: "github")
                    Picker("Type", selection: draft.isURL) {
                        Text("Command").tag(false)
                        Text("URL").tag(true)
                    }
                    .pickerStyle(.segmented)
                }
                if draft.wrappedValue.isURL {
                    Section("URL") {
                        field("URL", text: draft.url, prompt: "https://mcp.example.com/mcp", keyboard: .URL)
                    }
                    Section {
                        lines("Headers", text: draft.headers, prompt: "Authorization: Bearer …")
                    } header: {
                        Text("Headers")
                    } footer: {
                        Text("One Name: value a line. Leave it empty for a server that asks you to sign in.")
                    }
                } else {
                    Section {
                        field("Command", text: draft.command, prompt: "npx -y @modelcontextprotocol/server-github")
                    } header: {
                        Text("Command")
                    } footer: {
                        Text("Comet runs it on your Mac, in the folder of each project that uses it.")
                    }
                    Section {
                        lines("Environment", text: draft.env, prompt: "GITHUB_TOKEN=…")
                    } header: {
                        Text("Environment")
                    } footer: {
                        Text("One NAME=value a line.")
                    }
                }
            }
            .listRowBackground(CometTheme.card2)
            .disabled(saving)
        }
        .settingsPage(draft.wrappedValue.previous.map { "Edit \($0)" } ?? "Add a Server")
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("Cancel") { store.mcpDraft = nil }
            }
            ToolbarItem(placement: .confirmationAction) {
                Button(saving ? "Saving…" : "Save", action: store.saveMcpServer)
                    // One change to the servers runs at a time, and another may run now.
                    .disabled(store.mcpServers.isBusy || !draft.wrappedValue.isReady)
            }
        }
    }

    private func field(_ label: String, text: Binding<String>, prompt: String, keyboard: UIKeyboardType = .asciiCapable) -> some View {
        TextField(label, text: text, prompt: Text(prompt).foregroundStyle(CometTheme.fg3))
            .cometFont(16)
            .keyboardType(keyboard)
            .modifier(PlainTyping())
    }

    private func lines(_ label: String, text: Binding<String>, prompt: String) -> some View {
        TextField(label, text: text, prompt: Text(prompt).foregroundStyle(CometTheme.fg3), axis: .vertical)
            .cometFont(14, design: .monospaced)
            .lineLimit(2...6)
            .modifier(PlainTyping())
    }
}

// Commands, names and keys go as they are typed.
struct PlainTyping: ViewModifier {
    func body(content: Content) -> some View {
        content
            .foregroundStyle(CometTheme.fg)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
    }
}
