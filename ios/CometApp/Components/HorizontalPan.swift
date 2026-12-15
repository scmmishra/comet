import SwiftUI
import UIKit

// A UIKit pan, so a row or a panel decides its direction before it takes the touch. A SwiftUI drag would take vertical
// scrolls from the list under it.
struct HorizontalPan: UIGestureRecognizerRepresentable {
    let canBegin: (CGFloat) -> Bool
    let onBegan: () -> Void
    let onChanged: (CGFloat) -> Void
    let onEnded: (CGFloat, CGFloat) -> Void

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator {
        Coordinator()
    }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.delegate = context.coordinator
        return pan
    }

    func updateUIGestureRecognizer(_ recognizer: UIPanGestureRecognizer, context: Context) {
        context.coordinator.canBegin = canBegin
    }

    func handleUIGestureRecognizerAction(_ recognizer: UIPanGestureRecognizer, context: Context) {
        let translation = recognizer.translation(in: recognizer.view).x
        switch recognizer.state {
        case .began:
            onBegan()
            onChanged(translation)
        case .changed:
            onChanged(translation)
        case .ended, .cancelled, .failed:
            onEnded(translation, recognizer.velocity(in: recognizer.view).x)
        default:
            break
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        private static let screenEdge: CGFloat = 24
        var canBegin: (CGFloat) -> Bool = { _ in false }

        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            guard let pan = recognizer as? UIPanGestureRecognizer, let view = pan.view else { return false }
            let translation = pan.translation(in: view)
            guard abs(translation.x) > abs(translation.y) else { return false }
            // Leave a touch that starts at the screen's left edge to the system.
            let start = pan.location(in: nil).x - pan.translation(in: nil).x
            guard start > Self.screenEdge else { return false }
            return canBegin(translation.x)
        }
    }
}
