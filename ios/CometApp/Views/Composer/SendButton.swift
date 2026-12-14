import CometKit
import SwiftUI

struct SendButton: View {
    enum Mode {
        case send
        case empty
        case stop
    }

    private static let size: CGFloat = 34
    // The return from a swipe: critically damped, so it settles with no bounce.
    private static let settle = 0.3
    private static let pillIn = Animation.timingCurve(0.23, 1, 0.32, 1, duration: 0.16)
    private static let pillOut = Animation.easeOut(duration: 0.12)
    private static let glyphSwap = Animation.easeOut(duration: 0.15)

    let mode: Mode
    // While the agent works, the choice Send makes and the other one a swipe or the menu makes.
    var followUp: FollowUpChoice?
    let onSend: (FollowUp?) -> Void
    let onStop: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var up: Double = Self.sceneHeldUp ?? 0
    @State private var sideways: Double = 0
    @State private var dragging = Self.sceneHeldUp != nil

    var body: some View {
        if mode == .send, let followUp, let other = followUp.other {
            swipeable(followUp, other: other)
        } else {
            Button(action: mode == .stop ? onStop : { onSend(nil) }) {
                circle(glyph: Image(systemName: mode == .stop ? "stop.fill" : "arrow.up"))
            }
            .buttonStyle(PressScale())
            .disabled(mode == .empty)
            .accessibilityLabel(mode == .stop ? "Stop" : "Send")
        }
    }

    // A tap sends with the main choice, a long press opens both, and a swipe up sends with the other. The swipe moves
    // only this button, by transform, so nothing in the composer lays out again while the finger moves.
    private func swipeable(_ choice: FollowUpChoice, other: FollowUp) -> some View {
        let main = choice.main, armed = SendSwipe.isArmed(up: up)
        return Menu {
            menuItem(main, isMain: true)
            menuItem(other, isMain: false)
        } label: {
            circle(glyph: ZStack {
                Image(systemName: "arrow.up")
                    .opacity(armed ? 0 : 1)
                    .blur(radius: armed ? 2 : 0)
                Image(systemName: other.icon)
                    .opacity(armed ? 1 : 0)
                    .blur(radius: armed ? 0 : 2)
            }
            .animation(Self.glyphSwap, value: armed))
        } primaryAction: {
            onSend(nil)
        }
        .menuStyle(.button)
        .buttonStyle(PressScale())
        // The button sits at the card's trailing edge, so the label lines up with it there and stays on screen.
        .overlay(alignment: .topTrailing) {
            pill(other, armed: armed)
                .fixedSize()
                .alignmentGuide(.top) { $0[.bottom] + 8 }
                .opacity(dragging ? 1 : 0)
                .scaleEffect(dragging ? 1 : 0.95, anchor: .bottomTrailing)
                .animation(dragging ? Self.pillIn : Self.pillOut, value: dragging)
                .allowsHitTesting(false)
        }
        .offset(y: reduceMotion ? 0 : -SendSwipe.offset(up: up))
        .highPriorityGesture(drag(choice))
        .sensoryFeedback(.impact(weight: .light), trigger: armed) { was, now in !was && now }
        .sensoryFeedback(.selection, trigger: armed) { was, now in was && !now }
        .accessibilityLabel("Send")
        .accessibilityHint("Swipe up to \(other.verb.lowercased()) instead")
        .accessibilityActions {
            Button(main.verb) { onSend(main) }
            Button(other.verb) { onSend(other) }
        }
        .zIndex(1)
    }

    private func drag(_ choice: FollowUpChoice) -> some Gesture {
        DragGesture(minimumDistance: SendSwipe.slop, coordinateSpace: .global)
            .onChanged { value in
                let lift = -value.translation.height, across = value.translation.width
                if !dragging {
                    guard SendSwipe.begins(up: lift, sideways: across) else { return }
                    dragging = true
                }
                up = lift
                sideways = across
            }
            .onEnded { value in
                guard dragging else { return }
                let velocity = -value.velocity.height
                if case .send(let chosen) = SendSwipe.release(up: up, sideways: sideways, velocity: velocity, choice: choice) {
                    onSend(chosen)
                }
                dragging = false
                sideways = 0
                let distance = SendSwipe.offset(up: up)
                let relative = distance > 0 ? max(velocity, 0) / distance : 0
                withAnimation(.interpolatingSpring(duration: Self.settle, bounce: 0, initialVelocity: relative)) { up = 0 }
            }
    }

    private func menuItem(_ followUp: FollowUp, isMain: Bool) -> some View {
        Button {
            onSend(followUp)
        } label: {
            Label(followUp.verb, systemImage: isMain ? "checkmark" : followUp.icon)
            Text(isMain ? followUp.explanation : "\(followUp.explanation) Swipe up on Send.")
        }
    }

    private func pill(_ other: FollowUp, armed: Bool) -> some View {
        Label(other.verb, systemImage: other.icon)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(armed ? CometTheme.accent : CometTheme.fg2)
            .padding(.horizontal, 10)
            .frame(height: 28)
            .glassEffect(.regular, in: Capsule())
            .animation(Self.glyphSwap, value: armed)
    }

    private func circle(glyph: some View) -> some View {
        glyph
            .font(.system(size: mode == .stop ? 13 : 16, weight: .bold))
            .foregroundStyle(foreground)
            .frame(width: Self.size, height: Self.size)
            .background(background, in: Circle())
            .contentShape(Circle())
    }

    private var foreground: Color {
        switch mode {
        case .send: .white
        case .empty: CometTheme.fg3
        case .stop: CometTheme.ground
        }
    }

    private var background: Color {
        switch mode {
        case .send: CometTheme.accent
        case .empty: CometTheme.fill2
        case .stop: CometTheme.fg
        }
    }

    private static var sceneHeldUp: Double? {
        #if DEBUG
        DebugScene.current?.sendSwipe
        #else
        nil
        #endif
    }
}

// Press feedback for a control used tens of times a day: a slight scale, and no other motion.
private struct PressScale: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

private extension FollowUp {
    var verb: String {
        switch self {
        case .steer: "Steer"
        case .queue: "Queue"
        }
    }

    var explanation: String {
        switch self {
        case .steer: "The agent reads it while it works."
        case .queue: "It waits until the agent finishes."
        }
    }

    var icon: String {
        switch self {
        case .steer: "arrow.up.right"
        case .queue: "list.bullet"
        }
    }
}
