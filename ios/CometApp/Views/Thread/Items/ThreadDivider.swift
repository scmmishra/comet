import SwiftUI

// A thin rule across the thread with a label in the middle, for hand-offs and compactions.
struct ThreadDivider<Label: View>: View {
    @ViewBuilder let label: Label

    var body: some View {
        HStack(spacing: 8) {
            Hairline()
            label
                .font(.system(size: 13))
                .foregroundStyle(CometTheme.fg3)
                .layoutPriority(1)
            Hairline()
        }
        .padding(.vertical, 12)
        .accessibilityElement(children: .combine)
    }
}
