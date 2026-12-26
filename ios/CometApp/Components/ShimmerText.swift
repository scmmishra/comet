import SwiftUI

// A label with a highlight that sweeps across it, again and again.
struct ShimmerText: View {
    private static let sweep = 1.8

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let text: String
    var size: CGFloat = 14
    var color = CometTheme.fg3
    // Seconds between two sweeps.
    var rest = 0.0
    var paused = false

    var body: some View {
        let label = Text(text).cometFont(size, weight: .medium)
        label
            .foregroundStyle(reduceMotion ? CometTheme.fg2 : color)
            .overlay {
                if !reduceMotion {
                    TimelineView(.animation(paused: paused)) { context in
                        let phase = min(context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: Self.sweep + rest) / Self.sweep, 1)
                        label
                            .foregroundStyle(CometTheme.fg)
                            .mask {
                                GeometryReader { geometry in
                                    LinearGradient(colors: [.clear, .black, .clear], startPoint: .leading, endPoint: .trailing)
                                        .frame(width: geometry.size.width * 0.5)
                                        .offset(x: (phase * 1.5 - 0.5) * geometry.size.width)
                                }
                            }
                    }
                }
            }
    }
}
