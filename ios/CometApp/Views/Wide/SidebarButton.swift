import SwiftUI

// The sidebar's own buttons, as the mock's `.gbtn.s40.glass` draws them: a flat 40 pt circle in the glass colour with a
// hairline edge, and no shadow, since nothing scrolls behind it. Liquid Glass is for the button that floats over the
// thread once the sidebar hides. Space details' ✕ in portrait has the same size and inset, so the panels mirror.
struct SidebarButton: View {
    static let size: CGFloat = 40
    static let touchTarget: CGFloat = 44
    // From the panel's top and trailing edges to the visible circle.
    static let inset: CGFloat = 14
    static var targetInset: CGFloat { inset - (touchTarget - size) / 2 }

    var systemImage = "sidebar.left"
    var label = "Hide Sidebar"
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(CometTheme.fg)
                .frame(width: Self.size, height: Self.size)
                .background {
                    Circle()
                        .fill(CometTheme.glass)
                        .strokeBorder(CometTheme.glassEdge, lineWidth: 0.5)
                }
                .frame(width: Self.touchTarget, height: Self.touchTarget)
                .contentShape(Circle())
        }
        .buttonStyle(PressScale())
        .hoverEffect(.highlight)
        .accessibilityLabel(label)
    }
}
