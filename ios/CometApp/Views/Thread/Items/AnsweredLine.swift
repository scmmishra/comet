import SwiftUI

// A request the user already answered stays as one line. The item says it was answered, not how.
struct AnsweredLine: View {
    let verb: String
    let detail: String

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "checkmark")
                .cometFont(12, weight: .semibold)
                .foregroundStyle(CometTheme.fg3)
                .cometWidth(16, scalingWith: 12)
            Text(verb)
                .cometFont(ThreadMetrics.stepSize, weight: .semibold)
                .foregroundStyle(CometTheme.fg)
            Text(detail)
                .cometFont(ThreadMetrics.stepSize)
                .foregroundStyle(CometTheme.fg2)
                .lineLimit(1)
        }
        .padding(.vertical, 5)
        .accessibilityElement(children: .combine)
    }
}
