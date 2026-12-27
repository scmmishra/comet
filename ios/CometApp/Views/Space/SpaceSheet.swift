import CometKit
import SwiftUI

// The project a thread works in, as the Mac's card stack shows it: the Space, plugin cards, the thread's subagents and
// background commands, the project's commands and the thread's settings. The phone shows it in a sheet, and a subagent opens on its own screen. The
// wide layout shows it in a panel beside or over the thread, and a subagent opens in a popover beside its row.
struct SpaceSheet: View {
    enum Presentation {
        case sheet(onSubagent: (String) -> Void)
        // A panel that slides over the thread has a close button.
        case panel(onClose: (() -> Void)?)
    }

    private static let closeSize = SidebarButton.size
    private static let panelTop: CGFloat = 20
    private static let earlierTrees = 3

    @Bindable var store: CometStore
    let tab: TabInfo
    let presentation: Presentation
    let onReview: () -> Void
    @State private var height: CGFloat = 420
    @State private var openSubagent: String?
    @State private var allEarlier = false
    @Environment(\.openTarget) private var openTarget

    private var space: Space? { store.spaces[tab.project] }
    private var entries: [CommandEntry] { store.commandEntries(project: tab.project) }
    private var session: TabSessionState { store.session(for: tab.id) }
    private var pluginCards: [DrawnView] { store.plugins.visibleCards(for: tab.id) }

    var body: some View {
        switch presentation {
        case .sheet:
            content
                .background(CometTheme.sheet)
                // The window's own toast is under this sheet.
                .overlay(alignment: .bottom) {
                    if let notice = store.notice { NoticeToast(notice: notice, onDismiss: store.dismissNotice).padding(.bottom, 8) }
                }
                .presentationDetents([.height(height)])
                .presentationDragIndicator(.visible)
                .presentationCornerRadius(34)
        case .panel(let onClose):
            content
                .environment(\.sheetGroupFill, CometTheme.card)
                .overlay(alignment: .topTrailing) {
                    if let onClose {
                        GlassCircleButton(
                            systemImage: "xmark", label: "Close", size: Self.closeSize, iconSize: 15,
                            touchTarget: SidebarButton.touchTarget, action: onClose
                        )
                        .padding(.top, SidebarButton.targetInset)
                        .padding(.trailing, SidebarButton.targetInset)
                    }
                }
        }
    }

    private var isPanel: Bool {
        if case .panel = presentation { true } else { false }
    }

    private var closes: Bool {
        if case .panel(let onClose) = presentation { onClose != nil } else { false }
    }

    private var content: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                let branch = store.branchFor(tab: tab)
                let matched = store.spaceForBranch(of: tab)
                SpaceHeader(
                    store: store,
                    project: store.project(tab.project),
                    branch: branch,
                    upstream: matched?.upstream,
                    path: store.displayPath(space?.root ?? tab.project)
                )
                .padding(.trailing, closes ? Self.closeSize + 12 : 0)
                // In a panel, the name lines up with the Mac's name in the sidebar across the window.
                .padding(.top, isPanel ? Self.panelTop : 22)
                if space != nil {
                    SheetGroup {
                        ChangesRow(changes: matched?.changes, showCount: matched != nil, onReview: onReview)
                        if let pr = matched?.pr {
                            SheetDivider()
                            PullRequestRow(pr: pr)
                        }
                        if let space, space.worktree != nil {
                            SheetDivider()
                            WorktreeRow(store: store, tabId: tab.id, space: space)
                        }
                    }
                }
                ForEach(pluginCards) { card in
                    SheetGroup(label: card.title) {
                        PluginView(view: card, store: store, project: tab.project, cardStyle: true)
                    }
                }
                if !session.subagents.isEmpty {
                    SheetGroup(label: session.subagents.heading) {
                        SubagentTree(nodes: session.subagentsByStart.tree(), row: subagentRow)
                    }
                }
                if !session.earlierSubagents.isEmpty {
                    let trees = session.earlierSubagents.tree()
                    let cut = !allEarlier && trees.count > Self.earlierTrees
                    SheetGroup(label: "Earlier turns") {
                        SubagentTree(nodes: cut ? Array(trees.prefix(Self.earlierTrees)) : trees, row: subagentRow)
                        if cut {
                            SheetDivider()
                            Button { allEarlier = true } label: {
                                Text("Show all \(session.earlierSubagents.count)")
                                    .cometFont(16)
                                    .foregroundStyle(CometTheme.accent)
                                    .padding(.horizontal, 16)
                                    .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .hoverEffect(.highlight)
                        }
                    }
                }
                if !session.background.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        SheetGroup(label: session.backgroundHeading) {
                            ForEach(Array(session.background.enumerated()), id: \.element.id) { index, command in
                                if index > 0 { SheetDivider() }
                                BackgroundRow(command: command, canSend: store.canSend) { store.stopBackgroundCommand(tabId: tab.id, id: command.id) }
                            }
                        }
                        if let note = store.backgroundNote(tab: tab) {
                            Text(note)
                                .cometFont(13)
                                .foregroundStyle(CometTheme.fg3)
                                .padding(.horizontal, 16)
                        }
                    }
                }
                if !entries.isEmpty {
                    SheetGroup(label: "Commands") {
                        ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                            if index > 0 { SheetDivider() }
                            ScriptRow(entry: entry, canSend: store.canSend) {
                                store.runCommands(project: tab.project, ids: entry.ids)
                            } onStop: {
                                store.stopCommands(project: tab.project, ids: entry.ids)
                            }
                        }
                    }
                }
                SheetGroup(label: "Thread") {
                    let model = store.modelLabel(for: tab)
                    SessionRows(agent: tab.agent, model: model.name, effort: model.effort, fast: store.isFast(for: tab), mode: tab.permissionMode, context: session.context)
                }
            }
            .padding(.horizontal, isPanel ? 14 : 16)
            .padding(.bottom, 24)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        .task { store.refreshProject(tab.project) }
        #if DEBUG
        .task { if isPanel { openSubagent = DebugScene.current?.subagentPopover } }
        #endif
    }

    @ViewBuilder
    private func subagentRow(_ node: SubagentNode) -> some View {
        switch presentation {
        case .sheet(let onSubagent):
            SubagentRow(store: store, tab: tab, node: node, onOpen: onSubagent)
        case .panel:
            SubagentRow(store: store, tab: tab, node: node) { openSubagent = $0 }
                .background(openSubagent == node.id ? CometTheme.fill : .clear)
                .popover(isPresented: Binding(get: { openSubagent == node.id }, set: { if !$0 { openSubagent = nil } }), arrowEdge: .trailing) {
                    SubagentPopover(store: store, tab: tab, subagentId: node.id)
                        .environment(\.openTarget) { target in
                            openSubagent = nil
                            openTarget?(target)
                        }
                        .popoverSurface()
                }
        }
    }
}
