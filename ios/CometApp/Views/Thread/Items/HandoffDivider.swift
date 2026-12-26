import CometKit
import SwiftUI

extension EnvironmentValues {
    @Entry var agents: [AgentInfo] = []
}

struct HandoffDivider: View {
    @Environment(\.agents) private var agents
    let from: AgentId
    let fromModel: String?
    let to: AgentId
    let toModel: String?

    var body: some View {
        let fromText = label(for: from, model: fromModel)
        let toText = label(for: to, model: toModel)
        ThreadDivider {
            HStack(spacing: 7) {
                AgentTile(agent: from, size: 18)
                Text(fromText).lineLimit(1)
                Image(systemName: "arrow.right")
                    .cometFont(11, weight: .semibold)
                    .foregroundStyle(CometTheme.fg3)
                AgentTile(agent: to, size: 18)
                Text(toText).lineLimit(1)
            }
        }
        .accessibilityLabel("Handed off from \(fromText) to \(toText)")
    }

    private func label(for agent: AgentId, model: String?) -> String {
        let info = agents.first { $0.id == agent }
        let name = info?.name ?? agent.displayName
        guard let model, !model.isEmpty else { return name }
        return "\(name) · \(info?.model(model)?.label ?? model)"
    }
}
