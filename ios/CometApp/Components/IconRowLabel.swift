import SwiftUI

struct IconRowLabel: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let systemImage: String
    let tint: Color
    let title: String
    var value: String?

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: systemImage)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(.white)
                .frame(width: 30, height: 30)
                .background(tint, in: RoundedRectangle(cornerRadius: 8.5, style: .continuous))
            // At the accessibility sizes the title and the value do not fit side by side, so the value goes under it.
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 2) {
                    titleText
                    valueText
                }
                Spacer(minLength: 12)
            } else {
                titleText
                Spacer(minLength: 12)
                valueText
            }
        }
    }

    private var titleText: some View {
        Text(title)
            .cometFont(16)
            .foregroundStyle(CometTheme.fg)
    }

    @ViewBuilder
    private var valueText: some View {
        if let value {
            Text(value)
                .cometFont(16)
                .foregroundStyle(CometTheme.fg2)
                .monospacedDigit()
                .lineLimit(1)
        }
    }
}
