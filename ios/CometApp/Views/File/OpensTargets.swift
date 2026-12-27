import CometKit
import SwiftUI

extension EnvironmentValues {
    // Opens a file or a review over the thread. Set by the screen or the panel that shows part of a thread.
    @Entry var openTarget: ((OpenTarget) -> Void)? = nil
}

extension View {
    // A link in the text below that names a file goes the same way. Any other link goes to the system.
    func opensTargets(_ open: @escaping (OpenTarget) -> Void) -> some View {
        environment(\.openTarget, open)
            .environment(\.openURL, OpenURLAction { url in
                guard let file = FileReference(target: url.absoluteString) else { return .systemAction }
                open(.file(file))
                return .handled
            })
    }
}
