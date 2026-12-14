import CometKit
import SwiftUI

struct HandoffDivider: View {
    let from: AgentId
    let to: AgentId

    var body: some View {
        ThreadDivider {
            HStack(spacing: 7) {
                AgentTile(agent: from, size: 18)
                Text("Handed over to")
                AgentTile(agent: to, size: 18)
                Text(to.displayName)
            }
        }
    }
}
