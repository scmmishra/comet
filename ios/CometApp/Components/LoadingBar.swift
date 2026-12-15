import SwiftUI

// A grey bar that holds the place of text while it loads. A shine runs across it, unless Reduce Motion is on. With no
// width it takes the width it is offered.
struct LoadingBar: View {
    var width: CGFloat?
    var height: CGFloat = 14
    var radius: CGFloat = 7

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        RoundedRectangle(cornerRadius: radius, style: .continuous)
            .fill(CometTheme.fill)
            .overlay {
                if !reduceMotion {
                    TimelineView(.animation) { context in
                        let phase = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.6) / 1.6
                        GeometryReader { geometry in
                            LinearGradient(colors: [.clear, CometTheme.fill2, .clear], startPoint: .leading, endPoint: .trailing)
                                .frame(width: geometry.size.width * 0.5)
                                .offset(x: (phase * 1.5 - 0.5) * geometry.size.width)
                        }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
                }
            }
            .frame(width: width, height: height)
    }
}
