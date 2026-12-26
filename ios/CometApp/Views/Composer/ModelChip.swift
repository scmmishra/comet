import CometKit
import SwiftUI

struct ModelChip: View {
    let agent: AgentId
    let model: String
    let effort: String?
    var fast: Bool = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                AgentGlyph(agent: agent, size: 15)
                    .foregroundStyle(agent == .claude ? CometTheme.claude : CometTheme.fg)
                Text(model)
                    .cometFont(14, weight: .semibold)
                    .foregroundStyle(CometTheme.fg)
                    .lineLimit(1)
                if fast {
                    Image(systemName: "bolt.fill")
                        .cometFont(11, weight: .semibold)
                        .foregroundStyle(CometTheme.amber)
                        .accessibilityHidden(true)
                }
                if let effort {
                    Text(effort)
                        .cometFont(14)
                        .foregroundStyle(CometTheme.fg2)
                        .lineLimit(1)
                        .fixedSize()
                }
                Image(systemName: "chevron.down")
                    .cometFont(11, weight: .semibold)
                    .foregroundStyle(CometTheme.fg3)
            }
            .tracking(-0.14)
            .padding(.horizontal, 10)
            .frame(minHeight: 34)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityLabel("Model, \(model)\(fast ? ", Fast" : "")\(effort.map { ", \($0) effort" } ?? "")")
    }
}
