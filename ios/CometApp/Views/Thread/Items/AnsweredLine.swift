import SwiftUI

// A request the user already answered stays as one line. The item says it was answered, not how.
struct AnsweredLine: View {
    let verb: String
    let detail: String

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "checkmark")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(CometTheme.fg3)
                .frame(width: 16)
            Text(verb)
                .font(.system(size: ThreadMetrics.stepSize, weight: .semibold))
                .foregroundStyle(CometTheme.fg)
            Text(detail)
                .font(.system(size: ThreadMetrics.stepSize))
                .foregroundStyle(CometTheme.fg2)
                .lineLimit(1)
        }
        .padding(.vertical, 5)
        .accessibilityElement(children: .combine)
    }
}
