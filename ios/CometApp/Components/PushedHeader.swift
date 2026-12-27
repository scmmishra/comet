import SwiftUI

// The header of a screen pushed over a thread, such as its review or a subagent: back, a title pill, and at most one
// button. The title is told whether it fills the phone's width.
struct PushedHeader<Title: View, Trailing: View>: View {
    private static var button: CGFloat { 44 }
    private static var gap: CGFloat { 10 }

    @Environment(\.wideLayout) private var wide
    let backLabel: String
    let onBack: () -> Void
    @ViewBuilder let title: (_ fills: Bool) -> Title
    @ViewBuilder let trailing: Trailing

    var body: some View {
        Group {
            if wide {
                CentredHeader(sides: Self.button + Self.gap) {
                    back
                } title: {
                    title(false)
                } trailing: {
                    trailing
                }
            } else {
                HStack(spacing: Self.gap) {
                    back
                    title(true)
                    // Keeps the title centred with no button.
                    ZStack { trailing }.frame(width: Self.button, height: Self.button)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 4)
        .padding(.bottom, 8)
    }

    private var back: some View {
        GlassCircleButton(systemImage: "chevron.left", label: backLabel, action: onBack)
    }
}
