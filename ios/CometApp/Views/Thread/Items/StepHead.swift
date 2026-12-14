import SwiftUI

// The head of a step line, and of a group of steps. A nil `open` draws no chevron.
struct StepHead: View {
    let icon: String
    let label: String
    let running: Bool
    let failed: Bool
    let open: Bool?
    var trailing: AnyView?

    var body: some View {
        HStack(spacing: 8) {
            Group {
                if running {
                    Spinner(size: .small)
                } else {
                    Image(systemName: icon)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(failed ? CometTheme.red : CometTheme.fg3)
                }
            }
            .frame(width: 16)
            Text(label)
                .font(.system(size: ThreadMetrics.stepSize))
                .foregroundStyle(failed ? CometTheme.red : CometTheme.fg2)
                .lineLimit(1)
                .truncationMode(.tail)
            if let open {
                OpenChevron(open: open)
            }
            Spacer(minLength: 8)
            if let trailing { trailing }
        }
        .padding(.vertical, 5)
        .contentShape(Rectangle())
    }
}
