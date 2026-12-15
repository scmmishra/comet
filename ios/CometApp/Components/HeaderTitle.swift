import SwiftUI

// The title and the line under it in the glass pill at the top of a thread, a review or a subagent. A thread's line
// ends with its running work, which stays in full while the words before it truncate.
struct HeaderTitle: View {
    let title: String
    let subtitle: String
    var running = 0
    // The phone's pill fills the header. The wide layout's pill fits its text, and centres in the header.
    var fills = true

    var body: some View {
        VStack(spacing: 0) {
            Text(title)
                .font(.system(size: 14.5, weight: .semibold))
                .tracking(-0.17)
                .foregroundStyle(CometTheme.fg)
            HStack(spacing: 5) {
                Text(subtitle)
                    .foregroundStyle(CometTheme.fg2)
                if running > 0 {
                    HStack(spacing: 4) {
                        Spinner(size: .small)
                        Text("\(running) running")
                            .foregroundStyle(CometTheme.accent)
                    }
                    .fixedSize()
                }
            }
            .font(.system(size: 11.5))
        }
        .lineLimit(1)
        .padding(.horizontal, fills ? 18 : 20)
        .frame(maxWidth: fills ? .infinity : nil)
        .frame(height: 44)
    }
}
