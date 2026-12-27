import CometKit
import SwiftUI

struct SessionRows: View {
    let agent: AgentId
    let model: String
    let effort: String?
    var fast = false
    let mode: PermissionMode
    let context: ContextReading?

    var body: some View {
        SheetRow("Model") {
            HStack(spacing: 6) {
                AgentGlyph(agent: agent, size: 14)
                    .foregroundStyle(agent.tint)
                if fast {
                    Image(systemName: "bolt.fill")
                        .cometFont(11, weight: .semibold)
                        .foregroundStyle(CometTheme.amber)
                        .accessibilityHidden(true)
                }
                Text(([model] + [fast ? "Fast" : nil, effort].compactMap { $0 }).joined(separator: " · "))
            }
        }
        SheetDivider()
        SheetRow("Mode") { Text(mode.displayName) }
        if let context {
            SheetDivider()
            SheetRow("Context") {
                HStack(spacing: 8) {
                    ContextRing(fraction: context.percent / 100)
                    Text("\(Int(context.percent.rounded()))% used")
                }
            }
        }
    }
}
