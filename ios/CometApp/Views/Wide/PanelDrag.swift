import CometKit
import SwiftUI

// The swipe on Space details, shared by the panel and the scrim behind it, so neither the layout nor the thread draws
// again while the finger moves.
@Observable
final class PanelDrag {
    var swipe = PanelSwipe()
    // From the release that closes the panel until it is gone. The thread takes its new place meanwhile, so the two move
    // together. Apart from `swipe`, which changes on every move of the finger.
    var closing = false

    init(width: Double) {
        swipe.width = width
    }

    func reset() {
        swipe.reset()
        closing = false
    }
}

// The panel follows the finger as a transform, so its content and the thread beside it lay out only once, as the finger
// lets go to close it.
struct SwipeToClosePanel: ViewModifier {
    let drag: PanelDrag
    let onClose: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        TimelineView(.animation(paused: drag.swipe.settle == nil)) { context in
            content.offset(x: drag.swipe.offset(at: context.date.timeIntervalSinceReferenceDate))
        }
        .gesture(HorizontalPan(canBegin: { drag.swipe.canBegin($0, at: Self.now) }, onBegan: {
            drag.swipe.begin(at: Self.now)
            // Caught on its way out, so the thread makes room for it again.
            if drag.closing { withAnimation(.snappy(duration: PanelSwipe.response)) { drag.closing = false } }
        }, onChanged: { drag.swipe.move($0) }, onEnded: { translation, velocity in
            guard drag.swipe.end(translation, velocity: velocity, at: Self.now, reduceMotion: reduceMotion) == .close else { return }
            if reduceMotion { return onClose() }
            let speed = PanelSwipe.followVelocity(velocity, over: drag.swipe.width)
            withAnimation(.interpolatingSpring(duration: PanelSwipe.response, bounce: 0, initialVelocity: speed)) { drag.closing = true }
        }))
        .task(id: drag.swipe.settle) {
            guard let settle = drag.swipe.settle else { return }
            try? await Task.sleep(for: .seconds(settle.spring.duration))
            if drag.swipe.finish(settle) { onClose() }
        }
        .onAppear { drag.reset() }
        #if DEBUG
        .task {
            guard let held = DebugScene.current?.heldSpaceSwipe else { return }
            drag.swipe.begin(at: Self.now)
            drag.swipe.move(held)
        }
        #endif
    }

    private static var now: Double { Date.now.timeIntervalSinceReferenceDate }
}

// The scrim behind a panel that slides over the thread fades as the swipe takes the panel away.
struct PanelScrim: View {
    let drag: PanelDrag?

    var body: some View {
        TimelineView(.animation(paused: drag?.swipe.settle == nil)) { context in
            CometTheme.panelScrim.opacity(remaining(at: context.date.timeIntervalSinceReferenceDate))
        }
    }

    private func remaining(at time: Double) -> Double {
        guard let swipe = drag?.swipe, swipe.width > 0 else { return 1 }
        return min(max(1 - swipe.offset(at: time) / swipe.width, 0), 1)
    }
}
