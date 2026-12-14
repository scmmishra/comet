import SwiftUI

// A status label with a highlight that sweeps across it while the work runs.
struct ShimmerText: View {
    private static let period = 1.8

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let text: String
    var size: CGFloat = 14

    var body: some View {
        let label = Text(text).font(.system(size: size, weight: .medium))
        label
            .foregroundStyle(reduceMotion ? CometTheme.fg2 : CometTheme.fg3)
            .overlay {
                if !reduceMotion {
                    TimelineView(.animation) { context in
                        let phase = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: Self.period) / Self.period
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
