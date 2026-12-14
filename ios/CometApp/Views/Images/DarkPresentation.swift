import SwiftUI
import UIKit

// The viewer is black in both themes, so its status bar and controls must be light. preferredColorScheme would leak
// into the app's scheme (see Appearance.apply), so this sets the style on the cover's own view controller instead,
// which reaches the status bar and ends when the cover closes.
struct DarkPresentation: UIViewRepresentable {
    func makeUIView(context: Context) -> Probe { Probe() }

    func updateUIView(_ view: Probe, context: Context) {}

    final class Probe: UIView {
        override func didMoveToWindow() {
            super.didMoveToWindow()
            var responder: UIResponder? = self
            while let next = responder?.next {
                if let controller = next as? UIViewController, controller.presentingViewController != nil {
                    controller.overrideUserInterfaceStyle = .dark
                    return
                }
                responder = next
            }
        }
    }
}
