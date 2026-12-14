import CometKit
import SwiftUI

// The project a thread works in, as the Mac's card stack shows it: the Space, its scripts and the session.
struct SpaceSheet: View {
    @Bindable var store: CometStore
    let tab: TabInfo
    let onReview: () -> Void
    @State private var height: CGFloat = 420

    private var space: Space? { store.spaces[tab.project] }
    private var entries: [CommandEntry] { store.commandEntries(project: tab.project) }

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
                    SessionRows(agent: tab.agent, model: model.name, effort: model.effort, mode: tab.permissionMode, context: store.session(for: tab.id).context)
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
