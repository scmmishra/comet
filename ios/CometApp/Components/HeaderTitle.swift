import SwiftUI

// The title and the line under it in the glass pill at the top of a thread or a review.
struct HeaderTitle: View {
    let title: String
    let subtitle: String

    var body: some View {
        VStack(spacing: 0) {
            Text(title)
                .font(.system(size: 14.5, weight: .semibold))
                .tracking(-0.17)
                .foregroundStyle(CometTheme.fg)
            Text(subtitle)
                .font(.system(size: 11.5))
                .foregroundStyle(CometTheme.fg2)
        }
        .lineLimit(1)
        .padding(.horizontal, 18)
        .frame(maxWidth: .infinity)
        .frame(height: 44)
    }
}
