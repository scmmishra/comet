import SwiftUI

struct NoticeLine: View {
    let text: String
    let warning: Bool

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 9) {
            Image(systemName: warning ? "exclamationmark.triangle" : "info.circle")
                .cometFont(13, weight: .medium)
                .foregroundStyle(warning ? CometTheme.amber : CometTheme.fg3)
            FindableText(AttributedString(text))
                .cometFont(14)
                .lineSpacing(2)
                .foregroundStyle(CometTheme.fg2)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 6)
    }
}
