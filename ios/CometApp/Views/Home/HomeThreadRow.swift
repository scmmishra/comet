import CometKit
import SwiftUI

struct HomeThreadRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let tab: TabInfo
    let status: TabStatus
    let unread: Bool
    let attention: Attention?
    let lastActivity: Date?
    let highlight: String
    let onOpen: () -> Void
    let onClose: () -> Void

    @State private var hovering = false

    var body: some View {
        Button(action: onOpen) {
            HStack(alignment: .top, spacing: 12) {
                AgentTile(agent: tab.agent, badge: attention)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 3) {
                    Text(highlighted(tab.title, query: highlight, size: 15.5, at: dynamicTypeSize))
                        .cometFont(15.5, weight: unread ? .semibold : .medium)
                        .tracking(-0.19)
                        .foregroundStyle(CometTheme.fg)
                        .lineLimit(1)
                    statusLine
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if let lastActivity {
                    TimelineView(.everyMinute) { context in
                        Text(ThreadAge.short(from: lastActivity, to: context.date))
                            .cometFont(12.5)
                            .monospacedDigit()
                            .foregroundStyle(CometTheme.fg3)
                    }
                    .padding(.top, 3)
                    .opacity(hovering ? 0 : 1)
                }
            }
            .padding(.vertical, 13)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        // A pointer over the row shows Close in place of the time, over it, so nothing else on the row moves.
        .overlay(alignment: .topTrailing) {
            if hovering { RowCloseButton(title: tab.title, action: onClose).padding(.top, 13) }
        }
        .onHover { hovering = $0 }
    }

    @ViewBuilder
    private var statusLine: some View {
        HStack(spacing: 6) {
            switch status {
            case .asking(let request):
                Text(request)
                    .foregroundStyle(CometTheme.amber)
                    .lineLimit(1)
            case .working(let label):
                Spinner(size: .small)
                Text(label ?? "Working")
                    .lineLimit(1)
            case .idle(let branch, let changes):
                if let branch {
                    Text(highlighted(branch, query: highlight, size: 13, at: dynamicTypeSize))
                        .lineLimit(1)
                }
                if let changes {
                    HStack(spacing: 4) {
                        Text("+\(changes.additions.formatted())").foregroundStyle(CometTheme.green)
                        Text("−\(changes.deletions.formatted())").foregroundStyle(CometTheme.red)
                    }
                    .monospacedDigit()
                    .fixedSize()
                }
            }
        }
        .cometFont(13)
        .foregroundStyle(CometTheme.fg2)
    }
}

struct RowCloseButton: View {
    private static let size: CGFloat = 24

    let title: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark")
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(CometTheme.fg2)
                .frame(width: Self.size, height: Self.size)
                .background(CometTheme.fill2, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.lift)
        .accessibilityLabel("Close \(title)")
    }
}
