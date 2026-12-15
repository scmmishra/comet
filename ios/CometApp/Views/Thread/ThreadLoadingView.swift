import SwiftUI

struct ThreadLoadingView: View {
    // A thread that loads for longer than this adds a spinner to the bars, so a slow load does not read as a stuck one.
    private static let slowAfter: Duration = .seconds(2)

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var slow = Self.sceneLoadsSlowly

    var body: some View {
        bars
            .overlay {
                if slow {
                    VStack(spacing: 10) {
                        Spinner()
                        Text("Still loading the thread…")
                            .font(.system(size: 13))
                            .foregroundStyle(CometTheme.fg3)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 14)
                    .background(CometTheme.ground, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .transition(.opacity)
                }
            }
            .task {
                try? await Task.sleep(for: Self.slowAfter)
                withAnimation(.easeOut(duration: 0.2)) { slow = true }
            }
            .accessibilityElement()
            .accessibilityLabel(slow ? "Still loading the thread" : "Loading thread")
    }

    private static var sceneLoadsSlowly: Bool {
        #if DEBUG
        DebugScene.current?.loadsSlowly == true
        #else
        false
        #endif
    }

    // At the same measure as the thread's text.
    private var bars: some View {
        GeometryReader { proxy in
            let line = proxy.size.width
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    Spacer()
                    bar(width: line * 0.62, height: 42, radius: 20)
                }
                bar(width: line * 0.34).padding(.top, 22)
                bar(width: line * 0.96).padding(.top, 10)
                bar(width: line * 0.88).padding(.top, 10)
                bar(width: line * 0.54).padding(.top, 10)
                bar(width: line, height: 120, radius: 14).padding(.top, 18)
                bar(width: line * 0.9).padding(.top, 10)
                bar(width: line * 0.7).padding(.top, 10)
                Spacer()
            }
            .frame(width: line)
        }
        .threadLine()
        .padding(.top, 12)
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
            .frame(width: width, height: height)
    }
}
