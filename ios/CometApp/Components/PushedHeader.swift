import SwiftUI

// The header of a screen pushed over a thread, such as its review or a subagent: back, and a title pill with no menu.
// The wide layout's pill fits its title, in the middle of the header, as the thread's does.
struct PushedHeader: View {
    private static let button: CGFloat = 44
    private static let gap: CGFloat = 10

    @Environment(\.wideLayout) private var wide
    let title: String
    let subtitle: String
    let backLabel: String
    let onBack: () -> Void

    var body: some View {
        GlassEffectContainer(spacing: Self.gap) {
            Group {
                if wide {
                    CentredHeader(sides: Self.button + Self.gap) {
                        back
                    } title: {
                        pill(fills: false)
                    } trailing: {
                        EmptyView()
                    }
                } else {
                    HStack(spacing: Self.gap) {
                        back
                        pill(fills: true)
                        // Keeps the title centred, where the thread has its menu.
                        Color.clear.frame(width: Self.button, height: Self.button)
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.top, 4)
            .padding(.bottom, 8)
        }
    }

    private var back: some View {
        GlassCircleButton(systemImage: "chevron.left", label: backLabel, action: onBack)
    }

    private func pill(fills: Bool) -> some View {
        HeaderTitle(title: title, subtitle: subtitle, fills: fills)
            .glassEffect(.regular, in: .capsule)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
    }
}
