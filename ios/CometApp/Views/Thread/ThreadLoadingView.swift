import SwiftUI

struct ThreadLoadingView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Spacer()
                bar(width: 0.62, height: 42, radius: 20)
            }
            bar(width: 0.34).padding(.top, 22)
            bar(width: 0.96).padding(.top, 10)
            bar(width: 0.88).padding(.top, 10)
            bar(width: 0.54).padding(.top, 10)
            bar(width: 1, height: 120, radius: 14).padding(.top, 18)
            bar(width: 0.9).padding(.top, 10)
            bar(width: 0.7).padding(.top, 10)
            Spacer()
        }
        .padding(.horizontal, ThreadMetrics.inset)
        .padding(.top, 12)
        .accessibilityElement()
        .accessibilityLabel("Loading thread")
    }

    private func bar(width: CGFloat, height: CGFloat = 14, radius: CGFloat = 7) -> some View {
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
            .frame(height: height)
            .containerRelativeFrame(.horizontal, alignment: .leading) { length, _ in (length - ThreadMetrics.inset * 2) * width }
    }
}
