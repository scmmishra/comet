import SwiftUI

// One pill in the row above the new-thread message: the project chip and the branch.
struct ContextPill<Mark: View>: View {
    let text: String
    var chevron = false
    @ViewBuilder let mark: Mark

    var body: some View {
        HStack(spacing: 5) {
            mark
                .cometFont(12.5, weight: .medium)
                .foregroundStyle(CometTheme.fg3)
            Text(text)
                .lineLimit(1)
            if chevron {
                Image(systemName: "chevron.down")
                    .cometFont(10, weight: .semibold)
                    .foregroundStyle(CometTheme.fg3)
            }
        }
        .cometFont(13.5, weight: .medium)
        .foregroundStyle(CometTheme.fg2)
        .padding(.horizontal, 9)
        .frame(minHeight: 28)
        .background(CometTheme.fill, in: Capsule())
        .contentShape(Capsule())
    }
}

extension ContextPill where Mark == Image {
    init(systemImage: String, text: String, chevron: Bool = false) {
        self.init(text: text, chevron: chevron) { Image(systemName: systemImage) }
    }
}
