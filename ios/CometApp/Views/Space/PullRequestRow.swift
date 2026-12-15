import CometKit
import SwiftUI

struct PullRequestRow: View {
    @Environment(\.openURL) private var openURL
    let pr: SpacePR

    var body: some View {
        Button {
            if let url = URL(string: pr.url) { openURL(url) }
        } label: {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: "arrow.triangle.pull")
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(tint)
                    .frame(width: 22, height: 22)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 2) {
                    Text(pr.title)
                        .font(.system(size: 16))
                        .foregroundStyle(CometTheme.fg)
                        .lineLimit(2)
                    Text(([("#\(pr.number)"), pr.stateLabel] + [pr.checksSummary].compactMap { $0 }).joined(separator: " · "))
                        .font(.system(size: 13))
                        .foregroundStyle(CometTheme.fg2)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 11)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityHint("Opens the pull request")
    }

    private var tint: Color {
        switch pr.stateLabel {
        case "Open": CometTheme.green
        case "Merged": Color(hex: 0x8957E5)
        default: CometTheme.fg3
        }
    }
}
