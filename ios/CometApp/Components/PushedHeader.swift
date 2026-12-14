import SwiftUI

// The header of a screen pushed over a thread, such as its review or a subagent: back, and a title pill with no menu.
struct PushedHeader: View {
    let title: String
    let subtitle: String
    let backLabel: String
    let onBack: () -> Void

    var body: some View {
        GlassEffectContainer(spacing: 10) {
            HStack(spacing: 10) {
                GlassCircleButton(systemImage: "chevron.left", label: backLabel, action: onBack)
                HeaderTitle(title: title, subtitle: subtitle)
                    .glassEffect(.regular, in: .capsule)
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isHeader)
                // Keeps the title centred, where the thread has its menu.
                Color.clear.frame(width: 44, height: 44)
            }
            .padding(.horizontal, 14)
            .padding(.top, 4)
            .padding(.bottom, 8)
        }
    }
}
