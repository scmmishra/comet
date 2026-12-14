import SwiftUI

struct ReviewHeader: View {
    let subtitle: String
    let onBack: () -> Void

    var body: some View {
        GlassEffectContainer(spacing: 10) {
            HStack(spacing: 10) {
                GlassCircleButton(systemImage: "chevron.left", label: "Thread", action: onBack)
                HeaderTitle(title: "Changes", subtitle: subtitle)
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
