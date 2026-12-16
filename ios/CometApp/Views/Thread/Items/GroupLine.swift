import SwiftUI

// Steps the core grouped under one summary. A live group names the step that runs now, under the thought behind it.
struct GroupLine: View {
    let label: String
    let kind: String
    let running: Bool
    let thought: String?
    let open: Bool
    let onToggle: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let thought {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: StepIcon.name(kind: "thought"))
                        .cometFont(13, weight: .medium)
                        .cometWidth(16, scalingWith: 13)
                    Text(thought)
                        .cometFont(ThreadMetrics.stepSize)
                        .lineLimit(4)
                }
                .foregroundStyle(CometTheme.fg3)
                .padding(.vertical, 5)
            }
            Button(action: onToggle) {
                StepHead(icon: StepIcon.name(kind: kind), label: label, running: running, failed: false, open: open)
            }
            .buttonStyle(.plain)
            .accessibilityValue(open ? "Open" : "Closed")
        }
    }
}
