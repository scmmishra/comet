import SwiftUI

// The work of a finished turn, folded into one line above its answer.
struct FoldLine: View {
    let label: String
    let open: Bool
    let onToggle: () -> Void

    var body: some View {
        Button(action: onToggle) {
            HStack(spacing: 6) {
                Text(label)
                    .font(.system(size: ThreadMetrics.stepSize))
                    .foregroundStyle(CometTheme.fg3)
                    .lineLimit(1)
                OpenChevron(open: open)
                Spacer(minLength: 0)
            }
            .padding(.vertical, 5)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(open ? "Open" : "Closed")
    }
}
