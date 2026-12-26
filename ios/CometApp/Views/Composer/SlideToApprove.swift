import CometKit
import SwiftUI

// A knob the user slides to the end of its track to approve. A tap does nothing, so a stray touch approves nothing.
struct SlideToApprove: View {
    private nonisolated static let height: CGFloat = 60
    private static let knob: CGFloat = 52
    private static let inset = (height - knob) / 2
    private static let shineRest = 1.0
    // The knob grows under the finger and turns to glass.
    private static let heldScale: CGFloat = 1.2
    private static let hold = Animation.spring(duration: 0.28, bounce: 0.15)
    private static let arm = Animation.easeOut(duration: 0.16)
    private static let finish = Animation.spring(duration: 0.24, bounce: 0)

    let approved: Bool
    let onApprove: () -> Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @GestureState private var touching = false
    @State private var held = Self.scenePlace != nil
    @State private var place = Self.scenePlace ?? 0
    @State private var start = 0.0
    @State private var travel = 0.0
    @State private var shown = Shown()

    private var armed: Bool { approved || ApproveSlide.isArmed(place, travel: travel) }

    var body: some View {
        ZStack(alignment: .leading) {
            Capsule()
                .fill(CometTheme.green.opacity(0.26))
                .frame(width: Self.height + place)
                .opacity(place > 0 ? 1 : 0)
            label
            knob
        }
        .frame(height: Self.height)
        .background(CometTheme.fill, in: Capsule())
        .overlay(Capsule().strokeBorder(CometTheme.separator, lineWidth: 0.5))
        .onGeometryChange(for: Double.self) { $0.size.width - Self.height } action: { travel = $0 }
        .onChange(of: approved) { _, approved in
            withAnimation(reduceMotion ? nil : Self.finish) { place = approved ? travel : 0 }
        }
        // A drag that iOS takes away ends with no `onEnded`. The user did not let go, so it approves nothing.
        .onChange(of: touching) { _, touching in
            if !touching, held { goHome(velocity: 0) }
        }
        .sensoryFeedback(.impact(weight: .light), trigger: held && armed) { was, now in !was && now }
        .sensoryFeedback(.success, trigger: approved) { _, now in now }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Approve")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { _ = onApprove() }
    }

    // The knob wipes the label away as it passes, so its glass has letters to bend.
    private var label: some View {
        ShimmerText(text: "Slide to approve", size: 17, color: CometTheme.fg2, rest: Self.shineRest, paused: held || approved)
            .lineLimit(1)
            .minimumScaleFactor(0.6)
            .padding(.leading, Self.height)
            .padding(.trailing, 20)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .mask(alignment: .leading) { Rectangle().padding(.leading, Self.inset + place) }
    }

    private var knob: some View {
        ZStack {
            Color.clear.glassEffect(armed ? .clear.tint(CometTheme.green.opacity(0.8)) : .clear, in: Circle())
            Circle()
                .fill(armed ? CometTheme.green : CometTheme.fg)
                .opacity(held ? 0 : 1)
            Image(systemName: "arrow.right")
                .foregroundStyle(held ? CometTheme.fg : CometTheme.ground)
                .opacity(armed ? 0 : ApproveSlide.arrowOpacity(place))
            Image(systemName: "checkmark")
                .foregroundStyle(.white)
                .opacity(armed ? 1 : 0)
        }
        .font(.system(size: 20, weight: .semibold))
        .frame(width: Self.knob, height: Self.knob)
        .animation(Self.arm, value: armed)
        .scaleEffect(held && !reduceMotion ? Self.heldScale : 1)
        .animation(Self.hold, value: held)
        .contentShape(Circle())
        .modifier(Slid(place: place, shown: shown))
        .padding(.leading, Self.inset)
        .highPriorityGesture(drag)
    }

    private var drag: some Gesture {
        DragGesture(minimumDistance: 0, coordinateSpace: .global)
            .updating($touching) { _, touching, _ in touching = true }
            .onChanged { value in
                if !held {
                    // Where it is on screen, so a knob on its way back is caught there.
                    start = shown.place
                    held = true
                }
                place = ApproveSlide.place(from: start, moved: value.translation.width, travel: travel)
            }
            .onEnded { value in
                guard held else { return }
                if ApproveSlide.isArmed(place, travel: travel), onApprove() {
                    held = false
                } else {
                    goHome(velocity: value.velocity.width)
                }
            }
    }

    private func goHome(velocity: Double) {
        held = false
        let relative = ApproveSlide.homeVelocity(from: place, velocity: velocity, travel: travel)
        withAnimation(.interpolatingSpring(duration: ApproveSlide.homeDuration, bounce: 0, initialVelocity: relative)) { place = 0 }
    }

    // Where the knob is drawn, also halfway through a spring. It is not observed, so writing it draws nothing.
    private final class Shown {
        var place = 0.0
    }

    private struct Slid: ViewModifier, Animatable {
        var place: Double
        let shown: Shown

        nonisolated var animatableData: Double {
            get { place }
            set { place = newValue }
        }

        func body(content: Content) -> some View {
            shown.place = place
            return content.offset(x: place)
        }
    }

    private static var scenePlace: Double? {
        #if DEBUG
        DebugScene.current?.approveSlide
        #else
        nil
        #endif
    }
}
