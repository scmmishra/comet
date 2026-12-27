import CometKit
import SwiftUI

struct PluginCommandMenuContent: View {
    let contributions: PluginContributions?
    let onOpenPanel: (PluginEntry) -> Void
    let onRunCommand: (PluginCommand) -> Void
    let onReload: () -> Void

    var body: some View {
        if let panels = contributions?.panels, !panels.isEmpty {
            Menu("Open Panel", systemImage: "rectangle.stack") {
                ForEach(panels) { panel in
                    Button(panel.title) { onOpenPanel(panel) }
                }
            }
        }
        if let commands = contributions?.commands, !commands.isEmpty {
            Menu("Commands", systemImage: "command") {
                ForEach(commands) { command in
                    Button(command.title) { onRunCommand(command) }
                }
            }
        }
        Button("Reload Plugins", systemImage: "arrow.clockwise", action: onReload)
    }
}

struct PluginCommandPrompt: ViewModifier {
    @Binding var command: PluginCommand?
    let onRun: (PluginCommand, String) -> Void
    @State private var text = ""

    func body(content: Content) -> some View {
        content.alert(
            command?.title ?? "",
            isPresented: Binding(get: { command != nil }, set: { if !$0 { command = nil } }),
            presenting: command
        ) { command in
            TextField(command.input ?? "Value", text: $text)
            Button("Cancel", role: .cancel, action: clear)
            Button("Run") {
                onRun(command, text)
                clear()
            }
        }
    }

    private func clear() {
        text = ""
        command = nil
    }
}

extension View {
    func pluginCommandPrompt(command: Binding<PluginCommand?>, onRun: @escaping (PluginCommand, String) -> Void) -> some View {
        modifier(PluginCommandPrompt(command: command, onRun: onRun))
    }
}

struct PluginSidebarView: View {
    enum Presentation {
        case screen(onBack: () -> Void, onOpenItem: () -> Void)
        case sidebar(onBack: () -> Void, onHide: () -> Void, onItemSelect: (() -> Void)? = nil)
    }

    @Bindable var store: CometStore
    let tabId: String
    let presentation: Presentation
    @State private var pendingCommand: PluginCommand?

    private var tab: TabInfo? { store.tabs.first { $0.id == tabId } }
    private var layout: TabLayout? { store.plugins.layouts[tabId] }
    private var sidebar: DrawnView? { layout?.sidebar }
    private var contributions: PluginContributions? { tab.flatMap { store.plugins.contributions[$0.project] } }

    private var isScreen: Bool {
        if case .screen = presentation { true } else { false }
    }

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background((isScreen ? CometTheme.ground : CometTheme.side).ignoresSafeArea())
            .safeAreaBar(edge: .top, spacing: 0) { header }
            .toolbar(.hidden, for: .navigationBar)
            .background {
                if isScreen { EdgeSwipeBack().frame(width: 0, height: 0) }
            }
            .pluginCommandPrompt(command: $pendingCommand) { command, input in
                store.runPluginCommand(tabId: tabId, command: command.id, input: input)
            }
            .task(id: "\(sidebar?.id ?? ""):\(store.connectionState.isConnected)") {
                // The wide layout reports for its sidebar, along with the panels it shows beside it.
                guard isScreen else { return }
                store.setPluginVisible(tabId: tabId, views: sidebar.map { [$0.id] } ?? [])
            }
            .onChange(of: layout != nil && sidebar == nil, initial: true) { _, hasNoSidebar in
                // A setup with only panels has nothing to show here.
                if hasNoSidebar, case .screen(_, let onOpenItem) = presentation { onOpenItem() }
            }
    }

    @ViewBuilder private var header: some View {
        switch presentation {
        case .screen(let onBack, let onOpenItem):
            HStack(spacing: 10) {
                GlassCircleButton(systemImage: "chevron.left", label: "Threads", action: onBack)
                title
                menu(size: 44, iconSize: 19) {
                    Button("Open Agent", systemImage: "bubble.left", action: onOpenItem)
                    Divider()
                    commands
                }
            }
            .padding(.horizontal, 14)
            .padding(.top, 4)
            .padding(.bottom, 8)
            .background { GroundFade(edge: .top) }
        case .sidebar(let onBack, let onHide, _):
            HStack(spacing: 6) {
                GlassCircleButton(systemImage: "chevron.left", label: "Threads", size: 36, iconSize: 15, touchTarget: 44, action: onBack)
                title
                menu(size: 36, iconSize: 15) { commands }
                SidebarButton(action: onHide)
            }
            .padding(.horizontal, SidebarButton.targetInset)
            .padding(.top, SidebarButton.targetInset)
            .padding(.bottom, 4)
            .background(CometTheme.side.ignoresSafeArea(.container, edges: .top))
        }
    }

    private var title: some View {
        let project = tab.map { store.project($0.project) }
        return HeaderTitle(
            title: sidebar?.title ?? tab?.title ?? "Workspace", subtitle: project?.name ?? "",
            mark: project.map { ProjectMark(store: store, project: $0, size: HeaderTitle.markSize) }, fills: true
        )
    }

    private func menu<Items: View>(size: CGFloat, iconSize: CGFloat, @ViewBuilder items: () -> Items) -> some View {
        Menu(content: items) {
            Image(systemName: "ellipsis")
                .font(.system(size: iconSize, weight: .medium))
                .foregroundStyle(CometTheme.fg)
                .frame(width: size, height: size)
                .cometGlass(in: .circle, interactive: true)
                .frame(width: 44, height: 44)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityLabel("Workspace Actions")
    }

    private var commands: some View {
        PluginCommandMenuContent(
            contributions: contributions,
            onOpenPanel: { entry in
                store.openPluginPanel(tabId: tabId, panel: entry.id)
                if case .screen(_, let onOpenItem) = presentation { onOpenItem() }
            },
            onRunCommand: run,
            onReload: { store.reloadPlugins() }
        )
    }

    @ViewBuilder private var content: some View {
        if let sidebar {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if case .screen(_, let onOpenItem) = presentation, let attention = store.attention(for: tabId) {
                        attentionBanner(attention, action: onOpenItem)
                    }
                    PluginView(view: sidebar, store: store, project: tab?.project, onItemSelect: { _, _ in
                        switch presentation {
                        case .screen(_, let onOpenItem): onOpenItem()
                        case .sidebar(_, _, let onItemSelect): onItemSelect?()
                        }
                    })
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
        } else {
            VStack(spacing: 10) {
                ProgressView()
                Text("Loading workspace…")
                    .cometFont(13)
                    .foregroundStyle(CometTheme.fg3)
            }
        }
    }

    private func attentionBanner(_ attention: Attention, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                AttentionDot(attention: attention)
                Text(attention == .needsYou ? "Agent needs attention" : "Open Agent")
                    .cometFont(14, weight: .medium)
                    .foregroundStyle(CometTheme.fg)
                Spacer(minLength: 8)
                Image(systemName: "chevron.right")
                    .cometFont(12, weight: .semibold)
                    .foregroundStyle(CometTheme.fg3)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .background(CometTheme.fill, in: .rect(cornerRadius: 12))
            .contentShape(.rect(cornerRadius: 12))
        }
        .buttonStyle(PressScale())
        .hoverEffect(.highlight)
    }

    private func run(_ command: PluginCommand) {
        if command.input == nil {
            store.runPluginCommand(tabId: tabId, command: command.id)
        } else {
            pendingCommand = command
        }
    }
}
