import SwiftUI

struct GlassCircleButton: View {
    let systemImage: String
    let label: String
    var size: CGFloat = 44
    var iconSize: CGFloat = 19
    // A circle smaller than this still takes touches this wide around it.
    var touchTarget: CGFloat = 0
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: iconSize, weight: .medium))
                .foregroundStyle(CometTheme.fg)
                .frame(width: size, height: size)
                .glassEffect(.regular.interactive(), in: .circle)
                .frame(width: max(size, touchTarget), height: max(size, touchTarget))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityLabel(label)
    }
}
