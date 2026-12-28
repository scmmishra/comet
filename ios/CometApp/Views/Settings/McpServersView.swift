import CometKit
import SwiftUI

// The servers every agent in Comet can use, from the user's own list on the Mac. The servers a repo brings are approved
// on the Mac, per project.
struct McpServersView: View {
    let store: CometStore

    var body: some View {
        let status = ManagedListStatus(list: store.mcpServers, connected: store.canSend, reading: "Reading the servers…", empty: "No servers yet.")
        List {
            Group {
                if status.isShown { Section { status } }
                if let servers = store.mcpServers.items, !servers.isEmpty {
                    Section {
                        ForEach(servers) { server in
                            NavigationLink(value: SettingsPage.mcpServer(server.name)) { McpServerRow(server: server) }
                        }
                    }
                }
                Section {
                    Button("Add a Server…", systemImage: "plus", action: store.addMcpServer)
                        .cometFont(16)
                        .disabled(!store.canSend)
                } footer: {
                    Text("Every agent in Comet can use these servers. Comet starts each one on your Mac and passes its tools to the agent.")
                }
            }
            .listRowBackground(CometTheme.card2)
        }
        .settingsPage("MCP Servers")
        .task(id: store.canSend) { if store.canSend { store.loadMcpServers() } }
    }
}

private struct McpServerRow: View {
    let server: McpServerListing

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                Text(server.name)
                    .cometFont(16)
                    .foregroundStyle(CometTheme.fg)
                Spacer(minLength: 8)
                Text(server.statusLabel)
                    .cometFont(14)
                    .foregroundStyle(server.statusColor)
            }
            Text(server.target)
                .cometFont(13)
                .foregroundStyle(CometTheme.fg2)
        }
        .lineLimit(1)
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}

extension McpServerListing {
    var statusLabel: String {
        if signingIn { return "Signing in…" }
        return switch status {
        case .connected: tools.count == 1 ? "1 tool" : "\(tools.count) tools"
        case .failed: "Failed"
        case .pending: "Starting…"
        case .disabled: "Off"
        case .needsAuth: "Sign in"
        case .notStarted: "Not started"
        case .unknown: ""
        }
    }

    var statusColor: Color {
        switch status {
        case .failed: CometTheme.red
        case .needsAuth: CometTheme.amber
        case .connected, .pending, .disabled, .notStarted, .unknown: CometTheme.fg2
        }
    }
}
