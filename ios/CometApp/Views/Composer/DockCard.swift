import CometKit
import SwiftUI

// The glass card a request from the agent docks in, above the composer.
struct DockCard<Content: View>: View {
    let agent: AgentId
    let title: String
    var counter: String?
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                AgentTile(agent: agent, size: 20)
                Text(title)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(CometTheme.fg2)
                    .lineLimit(1)
                Spacer(minLength: 0)
                if let counter {
                    Text(counter)
                        .font(.system(size: 13))
                        .monospacedDigit()
                        .foregroundStyle(CometTheme.fg3)
                }
            }
            content
        }
        .padding(16)
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
    }
}
