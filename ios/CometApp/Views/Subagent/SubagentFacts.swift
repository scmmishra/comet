import CometKit
import SwiftUI

// The top of a subagent's screen: who runs it and for how long, its summary once it ends, and its task.
struct SubagentFacts: View {
    let subagent: Subagent
    let agentName: (AgentId) -> String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                Text(subagent.facts(agentName: agentName, now: context.date))
                    .font(.system(size: 13))
                    .monospacedDigit()
                    .foregroundStyle(CometTheme.fg3)
            }
            if let summary = subagent.summary {
                Text(summary)
                    .font(.system(size: 15))
                    .foregroundStyle(CometTheme.fg2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let prompt = subagent.prompt {
                Text(prompt)
                    .font(.system(size: 14))
                    .foregroundStyle(CometTheme.fg2)
                    .lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(CometTheme.fill, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            }
        }
        .padding(.bottom, 6)
    }
}
