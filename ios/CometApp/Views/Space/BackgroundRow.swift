import CometKit
import SwiftUI

struct BackgroundRow: View {
    let command: BackgroundCommand
    let onStop: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: StepIcon.name(kind: "command"))
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(CometTheme.fg2)
                .frame(width: 30, height: 30)
                .background(CometTheme.fill2, in: RoundedRectangle(cornerRadius: 8.7, style: .continuous))
            VStack(alignment: .leading, spacing: 3) {
                Text(command.label)
                    .font(.system(size: 15, design: .monospaced))
                    .foregroundStyle(CometTheme.fg)
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    Text(command.elapsed(now: context.date))
                        .font(.system(size: 13))
                        .monospacedDigit()
                        .foregroundStyle(CometTheme.fg2)
                }
            }
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
            Button(action: onStop) {
                Image(systemName: "stop.fill")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(CometTheme.fg)
                    .frame(width: 32, height: 32)
                    .background(CometTheme.fill2, in: Circle())
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .accessibilityLabel("Stop \(command.label)")
        }
        .padding(.leading, 16)
        .padding(.trailing, 12)
        .padding(.vertical, 9)
        .frame(minHeight: 58)
    }
}
