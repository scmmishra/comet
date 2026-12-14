import SwiftUI

// Fades the thread into the ground behind a bar of glass controls, so the text under them does not read through the
// glass. At the bottom it rises a little above the bar and is solid from the bar's edge down past the home indicator.
// At the top it is solid behind the status bar and clears just below the controls. Either way it grows with its bar.
struct GroundFade: View {
    static let rise: CGFloat = 36

    let edge: VerticalEdge

    var body: some View {
        Group {
            switch edge {
            case .top:
                LinearGradient(stops: [.init(color: CometTheme.ground, location: 0), .init(color: CometTheme.ground, location: 0.5), .init(color: CometTheme.ground.opacity(0), location: 1)], startPoint: .top, endPoint: .bottom)
                    .padding(.bottom, -Self.rise / 2)
                    .ignoresSafeArea(.container, edges: .top)
            case .bottom:
                VStack(spacing: 0) {
                    LinearGradient(colors: [CometTheme.ground.opacity(0), CometTheme.ground], startPoint: .top, endPoint: .bottom)
                        .frame(height: Self.rise)
                    CometTheme.ground
                }
                .padding(.top, -Self.rise)
                .ignoresSafeArea(.container, edges: .bottom)
            }
        }
        .allowsHitTesting(false)
    }
}
