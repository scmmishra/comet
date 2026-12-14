import SwiftUI

struct Spinner: View {
    enum Size {
        case small
        case regular

        var diameter: CGFloat { self == .small ? 11 : 14 }
        var lineWidth: CGFloat { self == .small ? 1.6 : 2 }
    }

    private static let period = 0.7

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var size: Size = .regular

    var body: some View {
        TimelineView(.animation(paused: reduceMotion)) { context in
            let turn = reduceMotion ? 0 : context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: Self.period) / Self.period
            ZStack {
                Circle()
                    .strokeBorder(CometTheme.fill2, lineWidth: size.lineWidth)
                Circle()
                    .inset(by: size.lineWidth / 2)
                    .trim(from: 0, to: 0.25)
                    .stroke(CometTheme.accent, lineWidth: size.lineWidth)
                    .rotationEffect(.degrees(turn * 360 - 135))
            }
        }
        .frame(width: size.diameter, height: size.diameter)
        .accessibilityHidden(true)
    }
}
