import SwiftUI

// The title and the line under it in the glass pill at the top of a thread, a review or a subagent. A thread's line
// ends with its running work and the subagents that need the user, in full while the words before it truncate.
struct HeaderTitle: View {
    static let markSize: CGFloat = 13

    let title: String
    let subtitle: String
    // Before a line that names a project.
    var mark: ProjectMark?
    var running = 0
    var needYou: String?
    // The phone's pill fills the space between the side buttons. The wide layout's pill fits its text and centres.
    var fills = true

    var body: some View {
        VStack(spacing: 0) {
            Text(title)
                .cometFont(14.5, weight: .semibold)
                .tracking(-0.17)
                .foregroundStyle(CometTheme.fg)
            HStack(spacing: 5) {
                mark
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
                if let needYou {
                    Text(needYou)
                        .foregroundStyle(CometTheme.amber)
                        .fixedSize()
                }
            }
            .cometFont(11.5)
        }
        .lineLimit(1)
        .padding(.horizontal, fills ? 18 : 20)
        .frame(maxWidth: fills ? .infinity : nil)
        .frame(minHeight: 44)
    }
}
