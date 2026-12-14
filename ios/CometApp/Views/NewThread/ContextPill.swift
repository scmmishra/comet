import SwiftUI

// One pill in the row above the new-thread message: the project chip and the branch.
struct ContextPill: View {
    let systemImage: String
    let text: String
    var chevron = false

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: systemImage)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(CometTheme.fg3)
            Text(text)
                .lineLimit(1)
            if chevron {
                Image(systemName: "chevron.down")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(CometTheme.fg3)
            }
        }
        .font(.system(size: 13.5, weight: .medium))
        .foregroundStyle(CometTheme.fg2)
        .padding(.horizontal, 9)
        .frame(height: 28)
        .background(CometTheme.fill, in: Capsule())
        .contentShape(Capsule())
    }
}
