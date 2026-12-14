import CometKit
import SwiftUI

// The project a thread works in, as the Mac's card stack shows it: the Space, the thread's subagents and background
// commands, its scripts and the session.
struct SpaceSheet: View {
    @Bindable var store: CometStore
    let tab: TabInfo
    let onReview: () -> Void
    let onSubagent: (String) -> Void
    @State private var height: CGFloat = 420

    private var space: Space? { store.spaces[tab.project] }
    private var entries: [CommandEntry] { store.commandEntries(project: tab.project) }
    private var session: TabSessionState { store.session(for: tab.id) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                SpaceHeader(
                    name: space?.name ?? tab.projectName,
                    branch: store.branchFor(tab: tab),
                    path: store.displayPath(space?.root ?? tab.project)
                )
                .padding(.top, 22)
                if let space {
                    SheetGroup {
                        ChangesRow(changes: space.changes, onReview: onReview)
                        if let pr = space.pr {
                            SheetDivider()
                            PullRequestRow(pr: pr)
                        }
                    }
                }
                if !session.subagents.isEmpty {
                    SheetGroup(label: session.subagentsHeading) {
                        ForEach(Array(session.subagentsByStart.enumerated()), id: \.element.id) { index, subagent in
                            if index > 0 { SheetDivider() }
                            SubagentRow(subagent: subagent, agent: subagent.agent ?? tab.agent) { onSubagent(subagent.id) }
                        }
                    }
                }
                if !session.background.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        SheetGroup(label: session.backgroundHeading) {
                            ForEach(Array(session.background.enumerated()), id: \.element.id) { index, command in
                                if index > 0 { SheetDivider() }
                                BackgroundRow(command: command) { store.stopBackgroundCommand(tabId: tab.id, id: command.id) }
                            }
                        }
                        if let note = store.backgroundNote(tab: tab) {
                            Text(note)
                                .font(.system(size: 13))
                                .foregroundStyle(CometTheme.fg3)
                                .padding(.horizontal, 16)
                        }
                    }
                }
                if !entries.isEmpty {
                    SheetGroup(label: "Scripts") {
                        ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                            if index > 0 { SheetDivider() }
                            ScriptRow(entry: entry) {
                                store.runCommands(project: tab.project, ids: entry.ids)
                            } onStop: {
                                store.stopCommands(project: tab.project, ids: entry.ids)
                            }
                        }
                    }
                }
                SheetGroup(label: "Session") {
                    let model = store.modelLabel(for: tab)
                    SessionRows(agent: tab.agent, model: model.name, effort: model.effort, mode: tab.permissionMode, context: session.context)
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 24)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(CometTheme.sheet)
        .presentationDetents([.height(height)])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .task { store.refreshProject(tab.project) }
    }
}
