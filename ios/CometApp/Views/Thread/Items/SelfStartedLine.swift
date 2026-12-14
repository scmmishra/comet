import CometKit
import SwiftUI

// What opened a turn the agent started itself, as the Mac app draws it: one faint line, not a message.
struct SelfStartedLine: View {
    let text: String

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: StepIcon.name(kind: "command"))
                .font(.system(size: 13, weight: .medium))
                .frame(width: 16)
            Text(text.oneLine)
                .font(.system(size: ThreadMetrics.stepSize))
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .foregroundStyle(CometTheme.fg3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 5)
    }
}
