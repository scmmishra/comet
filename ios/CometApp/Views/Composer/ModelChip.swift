import CometKit
import SwiftUI

struct ModelChip: View {
    let agent: AgentId
    let model: String
    let effort: String?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                AgentGlyph(agent: agent, size: 15)
                    .foregroundStyle(agent == .claude ? CometTheme.claude : CometTheme.fg)
                Text(model)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(CometTheme.fg)
                    .lineLimit(1)
                if let effort {
                    Text(effort)
                        .font(.system(size: 14))
                        .foregroundStyle(CometTheme.fg2)
                        .lineLimit(1)
                        .fixedSize()
                }
                Image(systemName: "chevron.down")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(CometTheme.fg3)
            }
            .tracking(-0.14)
            .padding(.horizontal, 10)
            .frame(height: 34)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityLabel("Model, \(model)\(effort.map { ", \($0) effort" } ?? "")")
    }
}
