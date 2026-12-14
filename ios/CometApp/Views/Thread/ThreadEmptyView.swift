import CometKit
import SwiftUI

struct ThreadEmptyView: View {
    let agent: AgentId
    let projectName: String

    var body: some View {
        VStack(spacing: 6) {
            AgentTile(agent: agent, size: 56)
            Text("New thread in \(projectName)")
                .font(.system(size: 19, weight: .semibold))
                .tracking(-0.38)
                .foregroundStyle(CometTheme.fg)
                .padding(.top, 14)
            Text("Ask \(agent.displayName) to read, edit or run commands in this project.")
                .font(.system(size: 15))
                .foregroundStyle(CometTheme.fg2)
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 44)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
