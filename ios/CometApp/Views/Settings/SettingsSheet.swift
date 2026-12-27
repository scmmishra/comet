import CometKit
import SwiftUI

enum SettingsPage: Hashable {
    case agents
    case agent(AgentId)
    case projects
    case project(String)
    case mcpServers
    case mcpServer(String)
    case skills
    case plugins
    case plugin(String)
    case appearance
    case dock
    case usage
}

struct SettingsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var store: CometStore
    @AppStorage(Appearance.storageKey) private var appearance: Appearance = .auto
    @State private var path: [SettingsPage]
    @State private var showingMac = false

    init(store: CometStore, page: SettingsPage? = nil) {
        self.store = store
        _path = State(initialValue: page.map { [$0] } ?? [])
    }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                Group {
                    Section {
                        if let mac = store.connectionState.pairedMac {
                            Button {
                                showingMac = true
                            } label: {
                                HStack(spacing: 8) {
                                    IconRowLabel(systemImage: "laptopcomputer", tint: Color(hex: 0x5E6AD2), title: "Mac", value: mac.hostname)
                                    Image(systemName: "chevron.right")
                                        .cometFont(13, weight: .semibold)
                                        .foregroundStyle(CometTheme.fg3)
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        } else {
                            IconRowLabel(systemImage: "laptopcomputer", tint: Color(hex: 0x5E6AD2), title: "Mac", value: "Not Paired")
                        }
                    }
                    if store.settings != nil {
                        Section {
                            NavigationLink(value: SettingsPage.agents) {
                                IconRowLabel(systemImage: "cpu", tint: Color(hex: 0xC65C3B), title: "Agents", value: store.settings.map { store.agentName($0.threads.agent) })
                            }
                            NavigationLink(value: SettingsPage.projects) {
                                IconRowLabel(systemImage: "folder", tint: Color(hex: 0x3250DF), title: "Projects")
                            }
                            NavigationLink(value: SettingsPage.mcpServers) {
                                IconRowLabel(systemImage: "server.rack", tint: Color(hex: 0x2E9E6A), title: "MCP Servers")
                            }
                            NavigationLink(value: SettingsPage.skills) {
                                IconRowLabel(systemImage: "graduationcap", tint: Color(hex: 0x7C3AED), title: "Skills")
                            }
                            NavigationLink(value: SettingsPage.plugins) {
                                IconRowLabel(systemImage: "puzzlepiece.extension", tint: Color(hex: 0x0096B8), title: "Plugins")
                            }
                        }
                    }
                    Section {
                        if !store.planUsageAgents.isEmpty {
                            NavigationLink(value: SettingsPage.usage) {
                                IconRowLabel(
                                    systemImage: "gauge.with.dots.needle.33percent", tint: Color(hex: 0xD9822B), title: "Usage",
                                    value: store.highestPlanUsage.map { "\(Int($0.rounded()))%" }
                                )
                            }
                        }
                        NavigationLink(value: SettingsPage.appearance) {
                            IconRowLabel(systemImage: "circle.lefthalf.filled", tint: Color(hex: 0x3A3B41), title: "Appearance", value: appearance.label)
                        }
                        if !store.allWorkspaceTabs.isEmpty {
                            NavigationLink(value: SettingsPage.dock) {
                                IconRowLabel(systemImage: "square.stack.3d.up", tint: CometTheme.accentFill, title: "Workspaces in Dock")
                            }
                        }
                    }
                    Section {
                        Toggle(isOn: demoData) {
                            IconRowLabel(systemImage: "sparkles", tint: Color(hex: 0x2E9E6A), title: "Demo Data")
                        }
                    } footer: {
                        if store.demoShown {
                            Text("The threads here are demo data. No Mac is connected.")
                        }
                    }
                    Section {
                        IconRowLabel(systemImage: "info", tint: Color(hex: 0x8E8E93), title: "About", value: Self.version)
                    }
                }
                .listRowBackground(CometTheme.card2)
            }
            .task(id: store.connectionState.isConnected) { store.refreshPlanUsage() }
            .settingsPage("Settings")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(role: .close) { dismiss() }
                }
            }
            .navigationDestination(for: SettingsPage.self) { page in
                switch page {
                case .agents:
                    AgentsView(store: store)
                case .agent(let id):
                    AgentSettingsView(store: store, id: id)
                case .projects:
                    ProjectsView(store: store)
                case .project(let dir):
                    ProjectSettingsView(store: store, dir: dir)
                case .mcpServers:
                    McpServersView(store: store)
                case .mcpServer(let name):
                    McpServerView(store: store, name: name)
                case .skills:
                    SkillsView(store: store)
                case .plugins:
                    PluginsSettingsView(store: store)
                case .plugin(let name):
                    PluginSettingsView(store: store, name: name)
                case .appearance:
                    AppearanceView(appearance: $appearance)
                case .dock:
                    CustomizeDockView(store: store)
                case .usage:
                    UsageView(agents: store.planUsageAgents)
                }
            }
        }
        // The window's own toast is under this sheet.
        .overlay(alignment: .bottom) {
            if !showingMac, let notice = store.notice {
                NoticeToast(notice: notice, onDismiss: store.dismissNotice)
                    .padding(.bottom, 8)
            }
        }
        .modifier(McpSignInPage(store: store))
        .onChange(of: store.connectionState) { old, new in
            if new.hasLeftMac(of: old) { dismiss() }
        }
        .sheet(isPresented: $showingMac) {
            MacSheet(store: store)
        }
        .sheet(item: $store.mcpDraft) { _ in
            McpServerForm(store: store)
        }
    }

    private var demoData: Binding<Bool> {
        Binding {
            store.demoShown
        } set: { on in
            if on { store.enableDemoMode() } else { store.exitDemoMode() }
        }
    }

    private static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "–"
}
