import SwiftUI

struct OpenChevron: View {
    let open: Bool

    var body: some View {
        Image(systemName: "chevron.right")
            .cometFont(11, weight: .semibold)
            .foregroundStyle(CometTheme.fg3)
            .rotationEffect(.degrees(open ? 90 : 0))
    }
}
