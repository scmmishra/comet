import CometKit
import SwiftUI

struct HomeThreadRow: View {
    private static let closeSize: CGFloat = 24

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
                    Text(highlighted(tab.title, query: highlight, size: 15.5))
                        .font(.system(size: 15.5, weight: unread ? .semibold : .medium))
                        .tracking(-0.19)
                        .foregroundStyle(CometTheme.fg)
                        .lineLimit(1)
                    statusLine
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if let lastActivity {
                    TimelineView(.everyMinute) { context in
                        Text(Self.age(from: lastActivity, to: context.date))
                            .font(.system(size: 12.5))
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
            if hovering { closeButton.padding(.top, 13) }
        }
        .onHover { hovering = $0 }
    }

    private var closeButton: some View {
        Button(action: onClose) {
            Image(systemName: "xmark")
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(CometTheme.fg2)
                .frame(width: Self.closeSize, height: Self.closeSize)
                .background(CometTheme.fill2, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.lift)
        .accessibilityLabel("Close \(tab.title)")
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
                    Text(highlighted(branch, query: highlight, size: 13))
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
        .font(.system(size: 13))
        .foregroundStyle(CometTheme.fg2)
    }

    private static func age(from date: Date, to now: Date) -> String {
        let minutes = Int(now.timeIntervalSince(date) / 60)
        switch minutes {
        case ..<1: return "now"
        case ..<60: return "\(minutes)m"
        case ..<(60 * 24): return "\(minutes / 60)h"
        case ..<(60 * 24 * 7): return "\(minutes / (60 * 24))d"
        default: return "\(minutes / (60 * 24 * 7))w"
        }
    }
}
