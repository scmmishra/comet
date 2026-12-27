import CometKit
import SwiftUI

struct SubagentRow: View {
    let store: CometStore
    let tab: TabInfo
    let node: SubagentNode
    let onOpen: (String) -> Void

    var body: some View {
        let subagent = node.subagent
        let stops = store.canSend && store.canStopSubagent(subagent, in: tab)
        HStack(spacing: 8) {
            Button { onOpen(subagent.id) } label: {
                HStack(spacing: 12) {
                    SubagentMark(subagent: subagent, tab: tab, size: SubagentMetrics.tile)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(subagent.description.oneLine)
                            .cometFont(16)
                            .foregroundStyle(CometTheme.fg)
                        SubagentStatus(subagent: subagent)
                            .cometFont(13)
                    }
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    Image(systemName: "chevron.right")
                        .cometFont(13, weight: .semibold)
                        .foregroundStyle(CometTheme.fg3)
                }
                .padding(.vertical, 9)
                .frame(minHeight: 58)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            if stops {
                Button { store.stopSubagent(tabId: tab.id, id: subagent.id) } label: {
                    Image(systemName: "stop.fill")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(CometTheme.fg)
                        .frame(width: 32, height: 32)
                        .background(CometTheme.fill2, in: Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
                .accessibilityLabel("Stop \(subagent.description.oneLine)")
            }
        }
        .padding(.leading, SubagentMetrics.inset(node.level))
        .padding(.trailing, stops ? 12 : 16)
    }
}

// Its state, and how long it has run or ran.
struct SubagentStatus: View {
    let subagent: Subagent
    var failed = CometTheme.fg2

    var body: some View {
        TimelineView(.animation(minimumInterval: 1, paused: !subagent.isRunning)) { context in
            Text(subagent.statusLine(now: context.date))
                .monospacedDigit()
                .foregroundStyle(ink)
        }
    }

    private var ink: Color {
        switch subagent.state {
        case .needsYou, .running: subagent.state.color
        case .failed: failed
        case .done, .stopped: CometTheme.fg2
        }
    }
}

// The agent's tile, with a dot for the subagent's state in a hole at its corner.
struct SubagentMark: View {
    let subagent: Subagent
    let tab: TabInfo
    let size: CGFloat

    var body: some View {
        AgentTile(agent: subagent.mark(in: tab), size: size)
            .overlay(alignment: .bottomTrailing) { dot(13).blendMode(.destinationOut) }
            .compositingGroup()
            .overlay(alignment: .bottomTrailing) { dot(9).foregroundStyle(subagent.state.color) }
    }

    private func dot(_ size: CGFloat) -> some View {
        Circle().frame(width: size, height: size).frame(width: 13, height: 13).offset(x: 6, y: 6)
    }
}

extension SubagentState {
    // As the Mac app's `Status::look` colours each state.
    var color: Color {
        switch self {
        case .needsYou: CometTheme.amber
        case .running: CometTheme.accent
        case .done: CometTheme.green
        case .failed: CometTheme.red
        case .stopped: CometTheme.fg3
        }
    }
}
