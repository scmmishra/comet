import CometKit
import SwiftUI

struct SubagentRow: View {
    let subagent: Subagent
    let agent: AgentId?
    var onStop: (() -> Void)? = nil
    let onOpen: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Button(action: onOpen) {
                HStack(spacing: 12) {
                    SubagentMark(state: subagent.state, agent: agent, size: 30)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(subagent.description.oneLine)
                            .cometFont(16)
                            .foregroundStyle(CometTheme.fg)
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            Text(subagent.statusLine(now: context.date))
                                .cometFont(13)
                                .monospacedDigit()
                                .foregroundStyle(subagent.state == .running ? CometTheme.accent : CometTheme.fg2)
                        }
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
            if let onStop {
                Button(action: onStop) {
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
        .padding(.leading, 16)
        .padding(.trailing, onStop == nil ? 16 : 12)
    }
}

// The agent's tile, with a dot for the subagent's state.
struct SubagentMark: View {
    let state: SubagentState
    let agent: AgentId?
    let size: CGFloat

    var body: some View {
        AgentTile(agent: agent, size: size)
            .overlay(alignment: .bottomTrailing) {
                Circle()
                    .fill(state.color)
                    .frame(width: 9, height: 9)
                    .padding(2)
                    .background(CometTheme.card2, in: Circle())
                    .offset(x: 4, y: 4)
            }
    }
}

extension SubagentState {
    // As the Mac app's `cards::status` colours each state.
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
