import SwiftUI

struct OpenChevron: View {
    let open: Bool

    var body: some View {
        Image(systemName: "chevron.right")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(CometTheme.fg3)
            .rotationEffect(.degrees(open ? 90 : 0))
    }
}
