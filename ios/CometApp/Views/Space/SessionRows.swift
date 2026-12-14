import CometKit
import SwiftUI

struct SessionRows: View {
    let agent: AgentId
    let model: String
    let effort: String?
    let mode: PermissionMode
    let context: ContextReading?

    var body: some View {
        row("Model") {
            HStack(spacing: 6) {
                AgentGlyph(agent: agent, size: 14)
                    .foregroundStyle(agent == .claude ? CometTheme.claude : CometTheme.fg)
                Text(([model] + [effort].compactMap { $0 }).joined(separator: " · "))
            }
        }
        SheetDivider()
        row("Mode") { Text(mode.displayName) }
        if let context {
            SheetDivider()
            row("Context") {
                HStack(spacing: 8) {
                    ContextRing(fraction: context.percent / 100)
                    Text("\(Int(context.percent.rounded()))% used")
                }
            }
        }
    }

    private func row<Value: View>(_ title: String, @ViewBuilder value: () -> Value) -> some View {
        HStack(spacing: 12) {
            Text(title)
                .foregroundStyle(CometTheme.fg)
            Spacer(minLength: 12)
            value()
                .foregroundStyle(CometTheme.fg2)
                .monospacedDigit()
                .lineLimit(1)
        }
        .font(.system(size: 16))
        .padding(.horizontal, 16)
        .frame(minHeight: 50)
        .accessibilityElement(children: .combine)
    }
}
