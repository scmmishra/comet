import CometKit
import SwiftUI

struct NewSessionSheet: View {
    @Environment(\.colorScheme) private var scheme
    @Bindable var store: CometStore
    let onCreated: (String) -> Void

    @State private var selectedProject = ""
    @State private var selectedAgent: AgentId = .claude
    @State private var browsing = false

    private var availableProjects: [String] {
        var seen = Set<String>()
        var all: [String] = []
        for path in store.tabs.map(\.project) + store.recentProjects {
            if seen.insert(path).inserted { all.append(path) }
        }
        return all
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                VStack(spacing: 4) {
                    Text(browsing ? "Choose Mac Folder" : "New Session")
                        .font(.system(size: 19, weight: .bold))
                        .foregroundStyle(CometTheme.fg(scheme))
                    Text(browsing ? (store.fsPath.isEmpty ? "Loading…" : store.fsPath) : "Pick a repository and agent on your Mac.")
                        .font(.system(size: 13.5))
                        .foregroundStyle(CometTheme.fg2(scheme))
                        .lineLimit(1)
                }

                if browsing {
                    folderBrowser
                } else {
                    pickerBody
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 24)
            .padding(.bottom, 28)
        }
        .background(CometTheme.card(scheme).ignoresSafeArea())
        .onAppear {
            selectedAgent = store.settings?.threads.agent ?? .claude
            selectedProject = store.tabs.first?.project ?? availableProjects.first ?? ""
        }
    }

    private var pickerBody: some View {
        VStack(spacing: 14) {
            if availableProjects.isEmpty {
                Text("No recent folders yet. Browse your Mac folders below.")
                    .font(.system(size: 13.5))
                    .foregroundStyle(CometTheme.fg2(scheme))
                    .padding(.vertical, 12)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(availableProjects, id: \.self) { path in
                            let name = URL(fileURLWithPath: path).lastPathComponent
                            let on = selectedProject == path
                            Button {
                                selectedProject = path
                            } label: {
                                Text(name)
                                    .font(.system(size: 13.5, weight: .medium))
                                    .foregroundStyle(on ? CometTheme.fg(scheme) : CometTheme.fg2(scheme))
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 9)
                                    .background(on ? CometTheme.blue.opacity(0.16) : CometTheme.raised(scheme), in: Capsule())
                                    .overlay(Capsule().stroke(on ? CometTheme.blue : .clear, lineWidth: 1))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }

            if !store.demoMode && store.connectionState.isConnected {
                Button {
                    browsing = true
                    store.browseFolder()
                } label: {
                    Label("Browse Mac Folders…", systemImage: "folder")
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(CometTheme.cometBlue)
                }
                .buttonStyle(.plain)
            }

            HStack(spacing: 8) {
                ForEach(AgentId.allCases) { agent in
                    let on = selectedAgent == agent
                    Button {
                        selectedAgent = agent
                    } label: {
                        VStack(spacing: 6) {
                            AgentGlyph(agent: agent, size: 18)
                                .foregroundStyle(agent == .claude ? CometTheme.claude : CometTheme.fg(scheme))
                            Text(agent.shortName)
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(on ? CometTheme.fg(scheme) : CometTheme.fg2(scheme))
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 12)
                        .background(on ? CometTheme.blue.opacity(0.14) : CometTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
                        .overlay(RoundedRectangle(cornerRadius: 14).stroke(on ? CometTheme.blue : CometTheme.hairline(scheme), lineWidth: on ? 1 : 0.5))
                    }
                    .buttonStyle(.plain)
                }
            }

            Button {
                guard !selectedProject.isEmpty else { return }
                let id = store.createTab(project: selectedProject, agent: selectedAgent)
                onCreated(id)
            } label: {
                Text("Start Session")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                    .frame(height: 48)
                    .background(selectedProject.isEmpty ? CometTheme.fg3(scheme).opacity(0.4) : CometTheme.blue, in: Capsule())
            }
            .disabled(selectedProject.isEmpty)
            .buttonStyle(.plain)
        }
    }

    private var folderBrowser: some View {
        VStack(spacing: 12) {
            HStack {
                if let parent = store.fsParent {
                    Button {
                        store.browseFolder(path: parent)
                    } label: {
                        Label("Up", systemImage: "chevron.left")
                            .font(.system(size: 13.5, weight: .medium))
                    }
                }
                Spacer()
                Button("Use Current Folder") {
                    if !store.fsPath.isEmpty {
                        selectedProject = store.fsPath
                    }
                    browsing = false
                }
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(CometTheme.cometBlue)
            }

            if store.fsLoading {
                ProgressView().padding(.vertical, 24)
            } else {
                VStack(spacing: 0) {
                    ForEach(store.fsEntries) { entry in
                        Button {
                            store.browseFolder(path: entry.path)
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: entry.git == true ? "arrow.triangle.branch" : "folder")
                                    .foregroundStyle(entry.git == true ? CometTheme.green : CometTheme.fg2(scheme))
                                Text(entry.name)
                                    .font(.system(size: 14.5))
                                    .foregroundStyle(CometTheme.fg(scheme))
                                Spacer()
                                Button("Open") {
                                    selectedProject = entry.path
                                    browsing = false
                                }
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(CometTheme.cometBlue)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 11)
                        }
                        .buttonStyle(.plain)
                        Divider().padding(.leading, 40)
                    }
                }
                .background(CometTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 16))
            }

            Button("Back") { browsing = false }
                .font(.system(size: 14))
                .foregroundStyle(CometTheme.fg2(scheme))
                .buttonStyle(.plain)
        }
    }
}
