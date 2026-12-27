import CometKit
import SwiftUI

// One server: whether it is on, how it does, its tools, and what to do with it.
struct McpServerView: View {
    let store: CometStore
    let name: String
    @Environment(\.dismiss) private var dismiss
    @State private var removing = false

    private var server: McpServerListing? { store.mcpServer(name) }
    // One change runs at a time, and a sign-in is one.
    private var busy: Bool { !store.canSend || store.mcpServers.job != nil }

    var body: some View {
        let status = ManagedListStatus(list: store.mcpServers, connected: store.canSend, reading: "Reading the server…", empty: "")
        List {
            Group {
                if status.isShown { Section { status } }
                if let server { details(server) }
            }
            .listRowBackground(CometTheme.card2)
        }
        .settingsPage(name)
        // The server was removed or renamed, here or on another device.
        .onChange(of: store.mcpServers.items != nil && server == nil, initial: true) { _, gone in
            if gone { dismiss() }
        }
        .task(id: store.canSend) { if store.canSend, store.mcpServers.items == nil { store.loadMcpServers() } }
        .confirmationDialog("Remove \(name)?", isPresented: $removing, titleVisibility: .visible) {
            Button("Remove", role: .destructive) { store.removeMcpServer(name) }
        } message: {
            Text("No agent can use it after that. Comet also forgets its sign-in.")
        }
    }

    @ViewBuilder
    private func details(_ server: McpServerListing) -> some View {
        Section {
            Toggle(isOn: Binding(get: { server.enabled }, set: { store.setMcpServer(name, enabled: $0) })) {
                Text("Use This Server")
                    .cometFont(16)
                    .foregroundStyle(CometTheme.fg)
            }
            .disabled(busy)
            state(server)
        } footer: {
            Text(server.target)
        }
        if !server.tools.isEmpty {
            Section("Tools") {
                ForEach(server.tools) { tool in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(tool.name)
                            .cometFont(14, design: .monospaced)
                            .foregroundStyle(CometTheme.fg)
                        if !tool.description.isEmpty {
                            Text(tool.description)
                                .cometFont(13)
                                .foregroundStyle(CometTheme.fg2)
                                .lineLimit(3)
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
        Section {
            Button("Edit…") { store.editMcpServer(server) }
            if server.signedIn { Button("Sign Out") { store.signOutMcpServer(name) } }
            Button("Remove", role: .destructive) { removing = true }
                .foregroundStyle(CometTheme.red)
        }
        .cometFont(16)
        .disabled(busy || server.signingIn)
    }

    private func state(_ server: McpServerListing) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text("Status")
                    .cometFont(16)
                    .foregroundStyle(CometTheme.fg)
                Text(server.status == .failed ? server.error ?? server.statusLabel : server.statusLabel)
                    .cometFont(14)
                    .foregroundStyle(server.statusColor)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            if server.signingIn || store.mcpSignIn?.name == name {
                button("Cancel", enabled: store.canSend) { store.cancelMcpSignIn(name) }
            } else {
                switch server.status {
                case .needsAuth: button("Sign In", primary: true) { store.signInMcpServer(name) }
                case .failed: button("Retry") { store.startMcpServer(name) }
                case .notStarted: button("List Tools") { store.startMcpServer(name) }
                case .connected, .pending, .disabled, .unknown: EmptyView()
                }
            }
        }
        .padding(.vertical, 4)
    }

    private func button(_ title: String, primary: Bool = false, enabled: Bool? = nil, action: @escaping () -> Void) -> some View {
        let enabled = enabled ?? !busy
        return Button(title, action: action)
            .buttonStyle(MiniButtonStyle(primary: primary))
            .disabled(!enabled)
            .opacity(enabled ? 1 : 0.45)
            .fixedSize()
    }
}
