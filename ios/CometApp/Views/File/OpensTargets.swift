import CometKit
import SwiftUI

extension EnvironmentValues {
    // Opens a file, a review or a terminal over the thread. Set by the screen or the panel that shows part of a thread.
    @Entry var openTarget: ((OpenTarget) -> Void)? = nil
}

extension View {
    // A link in the agent's text below that names a file goes to `openTarget`. Any other link goes to the system.
    func linksOpenTargets() -> some View {
        modifier(LinksOpenTargets())
    }
}

private struct LinksOpenTargets: ViewModifier {
    @Environment(\.openTarget) private var openTarget

    func body(content: Content) -> some View {
        content.environment(\.openURL, OpenURLAction { url in
            guard let openTarget, let file = FileReference(target: url.absoluteString) else { return .systemAction }
            openTarget(.file(file))
            return .handled
        })
    }
}
