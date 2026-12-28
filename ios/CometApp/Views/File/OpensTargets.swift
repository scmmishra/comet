import CometKit
import SwiftUI

// Opens a file, a review or a terminal over the thread. The environment holds this object and not the closure: SwiftUI
// cannot compare two closures, so a new one on each update would draw every view that reads it again.
@MainActor
final class TargetOpener {
    fileprivate var open: (OpenTarget) -> Void = { _ in }

    func callAsFunction(_ target: OpenTarget) {
        open(target)
    }
}

extension EnvironmentValues {
    // Set by the screen or the panel that shows part of a thread.
    @Entry var openTarget: TargetOpener? = nil
}

extension View {
    func opensTargets(_ open: @escaping (OpenTarget) -> Void) -> some View {
        modifier(OpensTargets(open: open))
    }

    // A link in the agent's text below that names a file goes to `openTarget`. Any other link goes to the system.
    func linksOpenTargets() -> some View {
        modifier(LinksOpenTargets())
    }
}

private struct OpensTargets: ViewModifier {
    @State private var opener = TargetOpener()
    let open: (OpenTarget) -> Void

    func body(content: Content) -> some View {
        opener.open = open
        return content.environment(\.openTarget, opener)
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
