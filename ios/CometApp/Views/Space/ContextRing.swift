import SwiftUI

struct ContextRing: View {
    let fraction: Double

    var body: some View {
        ZStack {
            Circle().stroke(CometTheme.fill2, lineWidth: 3)
            Circle()
                .trim(from: 0, to: min(max(fraction, 0), 1))
                .stroke(CometTheme.accent, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                .rotationEffect(.degrees(-90))
        }
        .frame(width: 17, height: 17)
        .accessibilityHidden(true)
    }
}
