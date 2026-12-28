import CometKit
import SwiftUI

struct ProjectHeader: View {
    let store: CometStore
    let project: ProjectIdentity
    let collapsed: Bool
    let setups: [PluginEntry]
    let onNewThread: () -> Void
    let onPastThreads: () -> Void
    let onOpenSetup: (PluginEntry) -> Void
    let onToggleCollapse: (() -> Void)?
    let onCloseAll: () -> Void

    private var name: String { project.name }

    var body: some View {
        HStack(spacing: 4) {
            HStack(spacing: 7) {
                ProjectMark(store: store, project: project)
                Text(name)
                    .cometFont(13, weight: .semibold)
                    .foregroundStyle(CometTheme.fg2)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button(action: onNewThread) {
                icon("plus")
            }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .accessibilityLabel("New Thread in \(name)")
            Menu {
                Button("New Thread", systemImage: "plus", action: onNewThread)
                Button("Past Threads", systemImage: "clock", action: onPastThreads)
                if !setups.isEmpty {
                    Menu("Open Setup", systemImage: "square.grid.2x2") {
                        ForEach(setups) { setup in
                            Button(setup.title) { onOpenSetup(setup) }
                        }
                    }
                }
                if let onToggleCollapse {
                    Button(collapsed ? "Expand" : "Collapse", systemImage: collapsed ? "chevron.down" : "chevron.up", action: onToggleCollapse)
                }
                Divider()
                Button("Close All Threads", systemImage: "xmark", role: .destructive, action: onCloseAll)
            } label: {
                icon("ellipsis")
            }
            .accessibilityLabel("\(name) Actions")
        }
        .foregroundStyle(CometTheme.fg2)
        .textCase(nil)
    }

    private func icon(_ name: String) -> some View {
        Image(systemName: name)
            .font(.system(size: 15, weight: .medium))
            .frame(width: 30, height: 30)
            .contentShape(Circle())
    }
}
